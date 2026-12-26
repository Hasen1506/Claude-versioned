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
import { dice } from "./golden/random.ts";
import { getExample, getJsonSchema } from "../server/examples.ts";
import { validateDataset } from "../server/engine/validate.ts";
import { computePlanBundle, runPlan } from "../server/engine/core.ts";
import { rollForward } from "../server/engine/execution.ts";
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

/** The table's own Upload: how many each recipe makes, and what is said of the rows that are not taken. */
const uploaded = (products: [string, string][], name: string, text: string) => {
  const d = { ...small(), products: products.map(([id, base_uom]) => ({ id, type: "FG", base_uom })) } as unknown as Dataset, cols = columnsFor(schema, "production_sources", "bom"), t = tableFor(parseDelimited(text), cols, "production_sources", true);
  const res = readRows(t.grid, cols, d, "production_sources", "bom", { dayFirst: true, lines: t.lines, under: t.under, above: [...t.above, name] } as never);
  applyRows(d, "production_sources", "bom", res.rows, false);
  return [Object.fromEntries((d.production_sources ?? []).map((s) => [s.product, s.output_qty ?? 1])), res.rows.flatMap((r) => r.problems)] as const;
};
const makesOf = (r: ReturnType<typeof start>) => Object.fromEntries(r.dataset.production_sources!.map((s) => [s.product, s.output_qty ?? 1]));

test("45: a title for 100 kg is about what is kept in kg, not about the pouches in the same file", () => {
  // 100 kg of masala take 70 kg of chilli and 32 kg of salt. A pouch takes 0.1 kg of it, 1 bag and 0.01 of a carton. 300 pouches take 30 kg of masala, 21 kg of chilli and 300 bags
  const lines = "Parent,Component,Qty,Unit,Plant\nMASALA,CHILLI,70,kg,Works\nMASALA,SALT,32,kg,Works\nPOUCH,MASALA,0.1,kg,Works\nPOUCH,BAG,1,Nos,Works\nPOUCH,CARTON,0.01,Nos,Works";
  const units = csv("products", "Item Code,Item Name,Unit,Type\nMASALA,Masala,kg,SFG\nPOUCH,Pouch 100 g,Nos,FG\nCHILLI,Chilli,kg,RM\nSALT,Salt,kg,RM\nBAG,Bag,Nos,PKG\nCARTON,Carton,Nos,PKG");
  const rest = [csv("stock", "Item,Plant,Qty\nPOUCH,Works,0"), csv("suppliers", "Supplier,Item,Lead Time (Days),Price\nCo,CHILLI,3,50\nCo,SALT,3,50\nCo,BAG,3,1\nCo,CARTON,3,1"), csv("orders", "Customer,Item,Delivery Date,Qty\nZenith,POUCH,15/02/2027,300")];
  const needs = (ds: Dataset, p: string) => computePlanBundle(ds as never).requirements.filter((r) => r.product === p && r.parent_order).reduce((t, r) => t + r.qty, 0);
  for (const files of [[csv("recipe_per_100kg", lines), units, ...rest], [csv("recipe_per_100kg", lines), ...rest], [csv("bom", `RECIPE - for 100 kg batch\n${lines}`), units, ...rest]]) {
    const r = start(files);
    assert.deepEqual(makesOf(r), { MASALA: 100, POUCH: 1 });
    assert.equal(asked(r, "batch").length + asked(r, "pack").length, 0);
    assert.deepEqual(["MASALA", "CHILLI", "BAG"].map((p) => +needs(r.dataset, p).toFixed(3)), [30, 21, 300]);
  }
  // a cooker counted in Nos under "BOM for 5 L"
  const cooker = csv("bom", "BOM for 5 L\nParent,Component,Qty,Unit,Plant\nCOOKER,LID,1,Nos,Works\nCOOKER,BODY,1,Nos,Works");
  assert.deepEqual(makesOf(start([cooker, csv("products", "Item Code,Item Name,Unit,Type\nCOOKER,Cooker 5 L,Nos,FG"), csv("stock", "Item,Plant,Qty\nCOOKER,Works,0")])), { COOKER: 1 });
  assert.deepEqual(makesOf(start([cooker, csv("stock", "Item,Plant,Qty\nCOOKER,Works,0")])), { COOKER: 1 });
  // and Upload
  const known: [string, string][] = [["MASALA", "kg"], ["POUCH", "EA"], ["CHILLI", "kg"], ["SALT", "kg"], ["BAG", "EA"], ["CARTON", "EA"]];
  const text = "plant,product,component,qty\nPune,MASALA,CHILLI,70\nPune,MASALA,SALT,32\nPune,POUCH,MASALA,0.1\nPune,POUCH,BAG,1\nPune,POUCH,CARTON,0.01";
  assert.deepEqual(uploaded(known, "recipe_per_100kg.csv", text), [{ MASALA: 100, POUCH: 1 }, []]);
});

test("46: each recipe in a sheet goes by its own title, and one that can't be right is asked", () => {
  const items = csv("products", "Item Code,Item Name,Unit,Type\nMIX,Mix,kg,FG\nDUO,Duo,kg,FG\nA,A,kg,RM\nB,B,kg,RM"), stock = csv("stock", "Item,Plant,Qty\nMIX,Works,0\nDUO,Works,0"), head = "Parent,Component,Qty,Plant";
  const kg: [string, string][] = [["MIX", "kg"], ["DUO", "kg"], ["A", "kg"], ["B", "kg"]], up = (text: string) => uploaded(kg, "bom.csv", text.replaceAll(head, "product,component,qty,plant").replaceAll("Works", "Pune"));
  const mix = "MIX,A,60,Works\nMIX,B,42,Works", duo = "DUO,A,30,Works\nDUO,B,21,Works";
  for (const between of [`RECIPE - for 50 kg batch\n${head}`, "RECIPE - for 50 kg batch", `,,,\n"RECIPE, for 50 kg batch",,,\n${head}`]) {
    const text = `RECIPE - for 100 kg batch\n${head}\n${mix}\n${between}\n${duo}`, r = start([items, stock, csv("bom", text)]);
    assert.deepEqual([makesOf(r), asked(r, "batch").length], [{ MIX: 100, DUO: 50 }, 0], between);
    const f = r.files.find((x) => x.name === "bom")!;
    assert.deepEqual([f.used, f.skipped], [4, []]);
    assert.deepEqual(up(text), [{ MIX: 100, DUO: 50 }, []]);
  }
  // the second has a title that doesn't say how many: 51 kg can't make the 100 of the first
  const no = `RECIPE - for 100 kg batch\n${head}\n${mix}\n${duo}`, r = start([items, stock, csv("bom", no)]), q = asked(r, "batch");
  assert.deepEqual(q.map((x) => [x.subject, x.unit]), [["DUO", "kg"]]);
  assert.match(q[0].why!, /says 100 kg, and 51 kg go into it/);
  assert.deepEqual(makesOf(start([items, stock, csv("bom", no)], { other: { "batch|DUO": "50" } } as Answers)), { MIX: 100, DUO: 50 });
  assert.match(up(no)[1].join(), /51 kg go into 100 kg/);
  // "per kg" is what the quantities are for, "batch size" what is cooked at a time: 0.6 + 0.42 = 1.02 kg make 1 kg, not 500
  const per = `Recipe per kg (batch size 500 kg)\n${head}\nMIX,A,0.6,Works\nMIX,B,0.42,Works`;
  assert.deepEqual([makesOf(start([items, stock, csv("bom", per)])), up(per)], [{ MIX: 1 }, [{ MIX: 1 }, []]]);
  // 1.02 kg under "for 500 kg" is asked and nothing is kept of it; so is 1,020 kg under "for 100 kg"
  for (const [title, n] of [["Recipe for 500 kg", 1], ["Recipe for 100 kg", 1000]] as const) {
    const text = `${title}\n${head}\nMIX,A,${0.6 * n},Works\nMIX,B,${0.42 * n},Works`, w = start([items, stock, csv("bom", text)]);
    assert.deepEqual([makesOf(w), asked(w, "batch").map((x) => x.value)], [{}, [""]]);
    assert.match(up(text)[1].join(), /say how many kg/);
  }
});

test("45, 46: whatever recipes a file holds, each makes what it is for, or is asked", () => {
  const G: Record<string, number> = { g: 0.001, kg: 1, t: 1000 };
  for (let seed = 1; seed <= 400; seed++) {
    const d = dice(seed), known = d.int(0, 2) > 0, right: Record<string, number> = {}, items = ["Item Code,Item Name,Unit,Type"], own: [string, string][] = [["R1", "kg"], ["R2", "kg"], ["BAG", "EA"]], head = "product,component,qty,plant", blocks: string[] = [];
    let last = 0;
    for (let k = 1; k <= d.int(1, 3); k++) { // recipes, each under its own title, or one after the other when they are for the same quantity
      const kg = d.pick([50, 100, 250, 1000]), unit = d.pick(["kg", "kg", "g", "t"]), id = `MIX${k}`, share = d.int(2, 8) / 10, title = d.pick([`RECIPE - for ${kg} kg batch`, `Batch size: ${kg} kg`, `BOM per ${kg} kg`, `Recipe for ${kg / 1000} MT`]);
      right[id] = kg / G[unit];
      own.push([id, unit]);
      items.push(`${id},${id},${unit},SFG`);
      const rows = `${id},R1,${+(kg * share).toFixed(3)},Pune\n${id},R2,${+(kg * (1.02 - share)).toFixed(3)},Pune`;
      blocks.push(last === kg && d.int(0, 1) ? rows : k === 1 || d.int(0, 1) ? `${title}\n${head}\n${rows}` : `${title}\n${rows}`);
      last = kg;
      if (d.int(0, 1)) { // and what it is packed in, counted in pieces
        const pack = `PACK${k}`;
        right[pack] = 1; own.push([pack, "EA"]); items.push(`${pack},${pack},Nos,FG`);
        blocks.push(`${pack},${id},${d.pick([0.1, 0.5, 25]) / G[unit]},Pune\n${pack},BAG,1,Pune`);
      }
    }
    const text = blocks.join("\n"), some = known || own.every(([, u]) => u === "kg" || u === "EA"), files = [csv("bom", text), csv("stock", "Item,Plant,Unit,Qty\nR1,Pune,kg,0\nR2,Pune,kg,0\nBAG,Pune,Nos,0")];
    if (some) {
      const r = start(known ? [...files, csv("products", [...items, "R1,R1,kg,RM", "R2,R2,kg,RM", "BAG,Bag,Nos,PKG"].join("\n"))] : files), got = makesOf(r), open = r.questions.map((q) => q.subject);
      for (const id of Object.keys(right)) if (!open.some((x) => x?.split("|")[0] === id)) assert.equal(+(got[id] ?? NaN).toFixed(6), +right[id].toFixed(6), `seed ${seed}, ${id}, ${known ? "" : "no "}products file:\n${text}`);
      assert.equal(known ? open.filter((x) => x && x in right).length : 0, 0, `seed ${seed} asks of ${open}`);
    }
    assert.deepEqual(uploaded(own, "bom.csv", text), [right, []], `seed ${seed}, Upload:\n${text}`);
  }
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

const inDays = (n: number, from = TODAY) => new Date(Date.parse(from) + n * 864e5).toISOString().slice(0, 10);
/** A factory and a depot with stock of MG, a supplier who brings it to the factory, orders [customer, days from today, qty]. */
const factoryAndDepot = (factory: number, depot: number, lead: number, orders: [string, number, number][], from = TODAY, more: ReturnType<typeof csv>[] = []) => [csv("stock", `Item,Plant,Qty\nMG,Pune Plant,${factory}\nMG,Delhi Depot,${depot}`),
  csv("suppliers", `Supplier,Item,Plant,Lead Time (Days),Price\nSteel Co,MG,Pune Plant,${lead},Rs 100`), csv("orders", `SO No,Customer,Item,Delivery Date,Qty\n${orders.map(([c, n, q], k) => `SO-${k + 1},${c},MG,${inDays(n, from)},${q}`).join("\n")}`), ...more];
const lateOf = (r: ReturnType<typeof start>) => [...computePlanBundle(r.dataset as never).reqCoverage].filter(([id]) => id.startsWith("D:")).reduce((t, [, c]) => t + c.lateQty, 0);
const boughtOf = (r: ReturnType<typeof start>) => runPlan(r.dataset as never).orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0);

test("47: goods the factory still gets count when it is worked out who serves a customer", () => {
  // the supplier brings 100 to the factory in 7 days, 2 more to Zenith: in time for day 10. By the depot it is 7 + 2 + 2 = 11 days
  for (const have of [0, 10, 40, 90]) {
    const files = factoryAndDepot(have, 5, 7, [["Zenith", 10, 100]]), r = start(files);
    assert.equal(lateOf(r), 0, `${have} at the factory`);
    assert.deepEqual(asked(r, "serves").map((q) => q.value), ["PUNE-PLANT"]);
    assert.ok(lateOf(start(files, { other: { "serves|Zenith": "DELHI-DEPOT" } } as Answers)) > 0);
  }
  // the same when it is made there of a part that takes 7 days, or is on an open purchase order
  const made = factoryAndDepot(0, 5, 7, [["Zenith", 12, 100]]).map((f) => (f.name === "suppliers" ? csv("suppliers", "Supplier,Item,Plant,Lead Time (Days),Price\nSteel Co,RM,Pune Plant,7,Rs 100") : f));
  assert.equal(lateOf(start([...made, csv("bom", "Parent,Component,Qty,Plant\nMG,RM,1,Pune Plant")])), 0);
  assert.equal(lateOf(start(factoryAndDepot(0, 5, 60, [["Zenith", 10, 100]], TODAY, [csv("open purchases", `PO No,Supplier,Item,Plant,Qty,Delivery Date\nPO-1,Steel Co,MG,Pune Plant,100,${inDays(7)}`)]))), 0);
});

test("48: who serves a customer is worked out again when the stock has moved, and an answer can be changed", () => {
  const next = inDays(7), again = (r: ReturnType<typeof start>, files: { name: string; grid: string[][] }[], answers: Answers = {}) => readWorkbook(files, r.dataset, answers, next);
  const one = start(factoryAndDepot(500, 5, 7, [["Zenith", 3, 100]])), week2 = factoryAndDepot(5, 500, 7, [["Zenith", 3, 100]], next);
  assert.deepEqual([lateOf(one), one.dataset.lanes!.find((l) => l.destination === "Zenith")!.origin], [0, "PUNE-PLANT"]);
  // the depot has 500 in the second week: it ships the 100, and nothing is bought
  const two = again(one, week2, { absent: { orders: "clear" } });
  assert.deepEqual([lateOf(two), boughtOf(two), asked(two, "serves").length], [0, 0, 0]);
  assert.equal(new Set(two.dataset.lanes!.map((l) => l.id)).size, two.dataset.lanes!.length);
  // chosen by the planner in the first week it stays, and is shown with what would be better, to be changed
  const said = start(factoryAndDepot(500, 5, 7, [["Zenith", 3, 100]]), { other: { "serves|Zenith": "PUNE-PLANT" } } as Answers), kept = again(said, week2, { absent: { orders: "clear" } }), q = asked(kept, "serves");
  assert.deepEqual([lateOf(kept), q.map((x) => x.value)], [95, ["PUNE-PLANT"]]);
  assert.match(q[0].why!, /^You chose .* with earlier files\. .* would by our estimate get more there in time/);
  const changed = again(said, week2, { absent: { orders: "clear" }, other: { "serves|Zenith": "DELHI-DEPOT" } });
  assert.deepEqual([lateOf(changed), boughtOf(changed)], [0, 0]);
  assert.match(asked(changed, "serves")[0].why!, /^You chose .*\. By our estimate it gets the most there in time/);
});

test("69, 70: a routes file that says who serves a customer is not asked about, and the reason given is true", () => {
  const routes = csv("routes", "From,To,Transit Days\nPune Plant,Delhi Depot,2\nDelhi Depot,Zenith,2"), files = factoryAndDepot(500, 5, 7, [["Zenith", 3, 100], ["Apex", 3, 100]], TODAY, [routes]);
  const r = start(files);
  assert.deepEqual(asked(r, "serves").map((q) => q.subject), ["Apex"]);
  assert.deepEqual(r.dataset.lanes!.filter((l) => l.destination === "Zenith").map((l) => l.origin), ["DELHI-DEPOT"]);
  assert.match(asked(r, "serves")[0].why!, /^The files don't say\. By our estimate from these files, Pune Plant gets the most/);
  const wrong = asked(start(files, { other: { "serves|Apex": "DELHI-DEPOT" } } as Answers), "serves")[0];
  assert.equal(wrong.why, "You chose Delhi Depot. Pune Plant would by our estimate get more there in time.");
});

test("47, 48: the place proposed is the best there is, this week and the next", () => {
  let asks = 0;
  for (let seed = 1; seed <= 250; seed++) {
    const d = dice(seed), week = (from: string) => factoryAndDepot(d.pick([0, 5, 40, 90, 300]), d.pick([0, 5, 40, 90, 300]), d.pick([2, 5, 7, 14]), [["Zenith", d.int(2, 14), d.int(1, 12) * 10], ...(d.int(0, 1) ? [["Zenith", d.int(2, 20), d.int(1, 12) * 10] as [string, number, number]] : [])], from);
    const files = week(TODAY), r = start(files), other = (at: string) => lateOf(start(files, { other: { "serves|Zenith": at } } as Answers));
    const least = Math.min(other("PUNE-PLANT"), other("DELHI-DEPOT"));
    asks += asked(r, "serves").length;
    assert.ok(lateOf(r) <= least + 1e-6, `seed ${seed}: ${lateOf(r)} late, ${least} at best`);
    // the next week's files give what they give a company that starts with them
    const later = inDays(7), next = week(later), two = readWorkbook(next, r.dataset, { absent: { orders: "clear" } }, later), fresh = readWorkbook(next, blank(), { replace: true }, later);
    assert.deepEqual([lateOf(two), boughtOf(two)], [lateOf(fresh), boughtOf(fresh)], `seed ${seed}, week 2`);
  }
  assert.ok(asks < 200, `asked ${asks} times of 250`);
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

test("72: a total by any other name is no item, and an item with such a name is", () => {
  const heads = ["", "G. ", "Grand ", "Sub-", "Net ", "Overall "], tails = ["", " Qty", " Quantity", " Stock", " Value", " Qty (Pcs)", " Nos.", ": 35", " Stock Qty", " - 2 items"];
  for (const h of heads) for (const t of tails) {
    const name = `${h}Total${t}`, r = start([csv("stock", `Item,Plant,Qty\nMG,Pune Plant,10\nTS,Pune Plant,25\n${name},Pune Plant,35`)]);
    assert.deepEqual(r.dataset.products!.map((p) => p.id), ["MG", "TS"], name);
    assert.match(r.files[0].skipped[0].why, /total/i);
    const ds = small();
    assert.deepEqual(upload(ds, "location_products", `Item,Plant,Qty\nFG,Pune,10\n${name},Pune,10`).problems, [], name);
    assert.equal(ds.location_products!.length, 1);
  }
  for (const name of ["Total Control Valve", "Totaliser", "Stockinette", "Subtotal Printer", "TOTAL-LUBE", "Net", "Total Quartz 5W-40"]) {
    assert.equal(start([csv("stock", `Item,Plant,Qty\nMG,Pune Plant,10\n${name},Pune Plant,35`)]).dataset.products!.length, 2, name);
  }
});

test("74: a title that says how many, in words the units don't have", () => {
  const list = "Parent,Component,Qty,Plant\nPUMP,BOLT,400,Works\nPUMP,BODY,100,Works", stock = csv("stock", "Item,Plant,Qty\nPUMP,Works,0"), known: [string, string][] = [["PUMP", "EA"], ["BOLT", "EA"], ["BODY", "EA"]];
  const both = (title: string, text = list) => {
    const r = start([stock, csv("products", "Item Code,Item Name,Unit\nPUMP,Pump 5 HP,Nos\nBOLT,Bolt,Nos\nBODY,Body,Nos"), csv("bom", `${title}\n${text}`)]);
    return [makesOf(r), asked(r, "batch").map((q) => q.value), uploaded(known, "bom.csv", `${title}\n${text.replace("Parent,Component,Qty,Plant", "product,component,qty,plant").replaceAll("Works", "Pune")}`)];
  };
  for (const title of ["Parts for 100 pumps", "BOM for 100 sets", "Batch size: 100 pumps", "Material for 100 nos"]) assert.deepEqual(both(title), [{ PUMP: 100 }, [], [{ PUMP: 100 }, []]], title);
  // 48 bolts and 12 bodies make a dozen
  assert.deepEqual(both("Recipe per dozen", list.replace("400", "48").replace("100", "12")), [{ PUMP: 12 }, [], [{ PUMP: 12 }, []]]);
  // "5 HP" and "3 phase" are sizes; "100 castings" may be how many of it are made: that is asked, and read as for 1 until it is answered
  for (const title of ["Parts for 5 HP pump", "Parts for 3 phase pump"]) assert.deepEqual(both(title), [{ PUMP: 1 }, [], [{ PUMP: 1 }, []]], title);
  const [makes, ask, up] = both("Parts for 100 castings");
  assert.deepEqual([makes, ask], [{ PUMP: 1 }, ["1"]]);
  assert.match((up as [object, string[]])[1].join(), /100 castings.*makes” column/);
  // one body can't make a dozen pumps
  assert.deepEqual(both("BOM for 12 nos", list.replace("400", "4").replace("100", "1")).slice(0, 2), [{ PUMP: 12 }, ["12"]]);
});

test("74: litres and kilograms are compared, roughly", () => {
  const items = csv("products", "Item Code,Item Name,Unit,Type\nPAINT,Paint,L,FG\nPIG,Pigment,kg,RM\nSOLV,Solvent,L,RM"), stock = csv("stock", "Item,Plant,Qty\nPAINT,Works,0"), known: [string, string][] = [["PAINT", "L"], ["PIG", "kg"], ["SOLV", "L"]];
  const both = (title: string, pig: number, solv: number) => {
    const r = start([items, stock, csv("bom", `${title}\nParent,Component,Qty,Plant\nPAINT,PIG,${pig},Works\nPAINT,SOLV,${solv},Works`)]);
    const [makes, no] = uploaded(known, "bom.csv", `${title}\nproduct,component,qty,plant\nPAINT,PIG,${pig},Pune\nPAINT,SOLV,${solv},Pune`);
    return [makesOf(r), asked(r, "batch").length, makes, no.length > 0];
  };
  // 60 kg and 50 L go into 1 L: no. Into 100 L: yes, pigment is heavy and takes little room. Into 1,000 L: no
  assert.deepEqual(both("Paint", 60, 50), [{}, 1, {}, true]);
  assert.deepEqual(both("Paint for 100 L", 60, 50), [{ PAINT: 100 }, 0, { PAINT: 100 }, false]);
  assert.deepEqual(both("Paint for 100 L", 25, 30), [{ PAINT: 100 }, 0, { PAINT: 100 }, false]);
  assert.deepEqual(both("Paint for 1000 L", 60, 50), [{}, 1, {}, true]);
  assert.deepEqual(both("Paint", 0.7, 0.6), [{ PAINT: 1 }, 0, { PAINT: 1 }, false]);
});

// ---- a forecast that comes in after its first days are over. 230 for December 2026, 23 working days Monday to Friday: 10 a day. From Tue 22 Dec
// eight are left (22 to 25, 28 to 31): 80. A new week on Tue 29 Dec leaves three: 30. The same file then says nothing new; one with 460 says 20 a day: 60.
const december = (qty: number) => csv("forecast", `Month,Item,Location,Forecast\nDec 2026,MG,Pune Plant,${qty}`);
const forecasts = (ds: Dataset) => (ds.demand ?? []).filter((d) => d.kind === "forecast").map((d) => [d.date, d.period_days, d.qty, d.made_on]);
test("115: goods that are only in the factory go straight to the customer, whatever else the depot sends there", () => {
  // both are 2 days from the shop, the factory 2 days from the depot. In 3 days: 50 pans from either, 50 lids from the factory only
  const files = [csv("places", "Place,Type\nFactory,plant\nDepot,warehouse\nShop,customer\nX,supplier"), csv("products", "Item code,Item name,Unit\nPAN,Pan,Nos\nLID,Lid,Nos"),
    csv("suppliers", "Item,Supplier,Price,Lead time days\nPAN,X,50,7\nLID,X,50,7"), csv("stock", "Item,Location,Stock\nPAN,Factory,100\nPAN,Depot,100\nLID,Factory,100\nLID,Depot,0"),
    csv("orders", `Customer,Item,Qty,Due date\nShop,PAN,50,${inDays(3)}\nShop,LID,50,${inDays(3)}`)];
  assert.equal(lateOf(start(files)), 0);
  // whatever is where, and whoever wants it when: two products brought in together are no later than each on its own
  const places = ["Pune Plant", "Delhi Depot"], items = ["MG", "TS"];
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), stock = items.map((i) => places.map((p) => [i, p, d.pick([0, 0, 5, 40, 90, 300])])), lead = d.pick([2, 7, 14]);
    const orders = items.map((i) => [...Array(d.int(1, 2))].map(() => [d.pick(["Zenith", "Apex"]), i, inDays(d.int(2, 12)), d.int(1, 12) * 10]));
    const late = (which: number[]) => lateOf(start([csv("stock", "Item,Plant,Qty\n" + which.flatMap((k) => stock[k]).map((x) => x.join()).join("\n")),
      csv("suppliers", "Supplier,Item,Plant,Lead Time (Days),Price\n" + which.map((k) => `Steel Co,${items[k]},Pune Plant,${lead},Rs 100`).join("\n")), csv("orders", "Customer,Item,Delivery Date,Qty\n" + which.flatMap((k) => orders[k]).map((x) => x.join()).join("\n"))]));
    assert.ok(late([0, 1]) <= late([0]) + late([1]) + 1e-6, `seed ${seed}: ${late([0, 1])} late together, ${late([0])} and ${late([1])} alone`);
  }
});

test("70: the place said to get the most of a product there in time does, and it is said to be an estimate", () => {
  // each customer's orders of each product, planned as proposed and with either place serving everybody everything: what is in time as proposed is the most
  const places = ["Pune Plant", "Delhi Depot"], items = ["MG", "TS"];
  let said = 0;
  const wrong: string[] = [];
  for (let seed = 1; seed <= 250; seed++) {
    const d = dice(seed), lead = d.pick([2, 7, 14]), orders = items.flatMap((i) => [...Array(d.int(1, 2))].map(() => ["Zenith", i, inDays(d.int(2, 12)), d.int(1, 12) * 10]));
    const files = [csv("stock", "Item,Plant,Qty\n" + items.flatMap((i) => places.map((p) => [i, p, d.pick([0, 0, 5, 40, 90, 300])].join())).join("\n")), csv("suppliers", "Supplier,Item,Plant,Lead Time (Days),Price\n" + items.map((i) => `Steel Co,${i},Pune Plant,${lead},Rs 100`).join("\n")),
      csv("orders", "Customer,Item,Delivery Date,Qty\n" + orders.map((o) => o.join()).join("\n"))];
    const r = start(files), q = asked(r, "serves")[0];
    if (!/gets the most there in time/.test(q?.why ?? "")) continue;
    said++;
    assert.match(q.why!, /by our estimate/i);
    const late = (x: ReturnType<typeof start>) => { const by: Record<string, number> = { MG: 0, TS: 0 }; for (const [id, c] of computePlanBundle(x.dataset as never).reqCoverage) if (id.startsWith("D:")) by[x.dataset.demand!.find((o) => id.includes(o.id!))!.product] += c.lateQty; return by; };
    const now = late(r);
    for (const at of ["PUNE-PLANT", "DELHI-DEPOT"]) { const other = late(start(files, { other: { "serves|Zenith": at } } as Answers)); for (const i of items) if (now[i] > other[i] + 1e-6) wrong.push(`seed ${seed}: ${i} ${now[i]} late as proposed, ${other[i]} from ${at}`); }
  }
  // it is said only where it holds whichever way the plan shares the goods out: never wrong, and still said
  assert.ok(said > 50 && !wrong.length, `${said}: ${wrong.join("; ")}`);
});
// Zenith wants 100 on Tue 29 Dec and 20 on 5 Jan, two days from either place, and 14 days to buy is too late for both. The factory has 40: in time for the 29th.
// 130 on order come into the depot on Sun 27 Dec: they leave on Monday, are with Zenith on the 30th, and only the 20 are in time. The depot got "the most there in time":
// not so. With nothing anywhere, none comes in time from either; with 100 in both, all of it from both.
test("70: what is said of the places that can serve a customer is so in the plan, or it is left to the plan", () => {
  const why = (files: ReturnType<typeof factoryAndDepot>, answers: Answers = {}) => asked(start(files, answers), "serves").map((q) => q.why), one = factoryAndDepot(40, 0, 14, [["Zenith", 14, 20], ["Zenith", 7, 100]], TODAY, [csv("open purchases", `PO No,Supplier,Item,Plant,Qty,Delivery Date\nP0,Steel Co,MG,Delhi Depot,130,${inDays(5)}`)]);
  assert.deepEqual(why(one), ["The files don't say. Delhi Depot is proposed because it has the goods or gets them. Whether another place gets more there in time, the plan will show."]);
  const chosen = { other: { "serves|Zenith": "DELHI-DEPOT" } } as Answers;
  assert.deepEqual(why(factoryAndDepot(0, 0, 14, [["Zenith", 3, 100]]), { other: { "serves|Zenith": "DELHI-DEPOT" } } as Answers).concat(why(factoryAndDepot(100, 100, 14, [["Zenith", 5, 100]]), chosen)),
    ["You chose Delhi Depot. By our estimate nothing gets there in time from any of these places.", "You chose Delhi Depot. By our estimate as much gets there in time from any of these places."]);
  // two or three places, one to three products and customers, goods on order: every such sentence held against the plan with each place chosen
  let said = 0;
  const wrong: string[] = [];
  for (let seed = 1; seed <= 400; seed++) {
    const d = dice(seed), places = ["Pune Plant", "Delhi Depot", ...(d.chance(0.5) ? ["Goa Depot"] : [])], items = ["MG", "TS", "RX"].slice(0, d.int(1, 3)), rows = (n: number, make: () => string[]) => Array.from({ length: n }, make).flat().join("\n");
    const files = [csv("stock", "Item,Plant,Qty\n" + items.flatMap((i) => places.map((p) => `${i},${p},${d.pick([0, 0, 5, 40, 90, 300])}`)).join("\n")), csv("suppliers", "Supplier,Item,Plant,Lead Time (Days),Price\n" + items.map((i) => `Steel Co,${i},Pune Plant,${d.pick([2, 7, 14])},Rs 100`).join("\n")),
      csv("orders", "Customer,Item,Delivery Date,Qty\n" + rows(d.int(2, 7), () => [`${d.pick(["Zenith", "Apex", "Omega"])},${d.pick(items)},${inDays(d.int(2, 14))},${d.int(1, 12) * 10}`])),
      ...(d.chance(0.4) ? [csv("open purchases", `PO No,Supplier,Item,Plant,Qty,Delivery Date\nP1,Steel Co,${d.pick(items)},${d.pick(places)},${d.int(1, 20) * 10},${inDays(d.int(1, 8))}`)] : [])];
    const first = start(files);
    for (const q of asked(first, "serves")) {
      const seen = q.choices!.map((c) => c.value).filter((v) => v && v !== "each"), names = new Map(q.choices!.map((c) => [c.label, c.value]));
      const of = (v: string) => { const r = v ? start(files, { other: { [`serves|${q.subject}`]: v } } as Answers) : first, b = computePlanBundle(r.dataset as never), own = r.dataset.demand!.filter((o) => o.location === q.subject), got = Object.fromEntries(own.map((o) => [o.product, 0]));
        for (const o of own) got[o.product] += o.qty - [...b.reqCoverage].filter(([id]) => id === `D:${o.id}` || id.startsWith(`D:${o.id}:`)).reduce((t, [, c]) => t + c.lateQty, 0);
        return { v, why: asked(r, "serves").find((x) => x.subject === q.subject)?.why ?? "", got }; };
      const runs = ["", ...seen].map(of), sum = (x: { got: Record<string, number> }) => Object.values(x.got).reduce((a, b) => a + b, 0), most = Math.max(...runs.map(sum));
      for (const x of runs) {
        const bad = (is: boolean) => { said++; if (!is) wrong.push(`seed ${seed} ${q.subject} ${x.v}: ${x.why} ${JSON.stringify(runs.map((r) => [r.v, r.got]))}`); };
        if (/each product comes from the place that gets the most/.test(x.why)) bad(Object.keys(x.got).every((i) => runs.every((r) => x.got[i] >= r.got[i] - 1e-6)));
        else if (/gets the most there in time/.test(x.why)) bad(sum(x) >= most - 1e-6 && most > 0);
        else if (/nothing gets there/.test(x.why)) bad(most <= 1e-6);
        else if (/as much gets there/.test(x.why)) bad(runs.every((r) => Math.abs(sum(r) - most) < 1e-6));
        else if (/ would by our estimate get more /.test(x.why)) bad([...names].some(([label, v]) => x.why.includes(`${label} `) && runs.some((r) => r.v === v && Object.keys(r.got).some((i) => r.got[i] > x.got[i] + 1e-6))));
      }
    }
  }
  assert.ok(said > 200 && !wrong.length, `${said} said, ${wrong.length} wrong: ${wrong.slice(0, 4).join("\n")}`);
});

test("121: a place that was chosen and has run empty is asked about again", () => {
  const next = inDays(7), chosen = { other: { "serves|Zenith": "DELHI-DEPOT" } } as Answers;
  const week2 = (first: ReturnType<typeof start>, files: ReturnType<typeof factoryAndDepot>, answers: Answers = {}) => readWorkbook(files.filter((f) => f.name !== "suppliers"), first.dataset, { absent: { orders: "clear" }, ...answers }, next);
  // Wed 30 Dec: the depot has none. By way of it the factory's goods come after 2 + 2 days, straight after 2: in time for day 3
  const one = start(factoryAndDepot(500, 5, 7, [["Zenith", 3, 100]]), chosen), files = factoryAndDepot(500, 0, 7, [["Zenith", 3, 100]], next), q = asked(week2(one, files), "serves");
  assert.deepEqual(q.map((x) => [x.value, x.why]), [["DELHI-DEPOT", "You chose Delhi Depot with earlier files. Pune Plant would by our estimate get more there in time."]]);
  assert.equal(lateOf(week2(one, files, { other: { "serves|Zenith": "PUNE-PLANT" } } as Answers)), 0);
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), at = d.pick(["DELHI-DEPOT", "PUNE-PLANT"]), week = (from: string) => factoryAndDepot(d.pick([0, 5, 40, 300]), d.pick([0, 5, 40, 300]), d.pick([2, 7, 14]), [["Zenith", d.int(2, 14), d.int(1, 12) * 10]], from);
    const first = week(TODAY), later = week(next), r = week2(start(first, { other: { "serves|Zenith": at } } as Answers), later);
    const best = Math.min(...["DELHI-DEPOT", "PUNE-PLANT"].map((x) => lateOf(week2(start(first), later, { other: { "serves|Zenith": x } } as Answers))));
    if (lateOf(r) > best + 1e-6) assert.equal(asked(r, "serves").length, 1, `seed ${seed}: ${lateOf(r)} late, ${best} at best, and nothing is asked`);
  }
});

test("89: a week or a month by any heading is read", () => {
  const heads = ["Week", "Week of", "Week starting", "Week commencing", "Week beginning", "Week start", "Week ending", "Week start date", "Week end date", "W/C", "Month starting", "Month ending", "Period start", "Period beginning", "Start date", "Forecast date", "WEEK COMMENCING", "Week-starting"];
  const file = (name: string, head: string) => csv(name, `${head},Item Code,Plant,${name === "sales" ? "Sales" : "Forecast"} Qty\n04/01/2027,MG,Pune Plant,70\n11/01/2027,MG,Pune Plant,70\n18/01/2027,MG,Pune Plant,70`);
  const total = (list: { qty: number }[] | undefined) => (list ?? []).reduce((t, x) => t + x.qty, 0);
  for (const head of heads) {
    const r = start([STOCK, SUPPLIER, file("forecast", head)]);
    assert.equal(r.dataset.demand!.filter((x) => x.kind === "forecast").reduce((t, x) => t + x.qty, 0), 210, head);
    const past = readWorkbook([STOCK, SUPPLIER, file("sales", head)], blank(), { replace: true }, "2027-02-01");
    assert.equal(total(past.dataset.history as never), 210, `sales, ${head}`);
    for (const ckey of ["demand", "history"] as const) {
      const ds = structuredClone(r.dataset); (ds as any)[ckey] = [];
      const up = upload(ds, ckey, file("forecast", head).grid.map((x) => x.join()).join("\n"));
      assert.deepEqual([up.problems, total((ds as any)[ckey])], [[], 210], `${ckey} upload, ${head}`);
    }
  }
});

test("50: a month's forecast brought in part of the way through counts the days left, once", () => {
  const first = start([STOCK, december(230)]).dataset;
  assert.deepEqual(forecasts(first), [["2026-12-22", 10, 80, "2026-12-22"]]);
  const later = rollForward(first as never, "2026-12-29").dataset as unknown as Dataset;
  assert.deepEqual(forecasts(later), [["2026-12-29", 3, 30, "2026-12-22"]]);
  const again = (qty: number) => forecasts(readWorkbook([december(qty)], later, {}, "2026-12-29").dataset);
  assert.deepEqual(again(230), [["2026-12-29", 3, 30, "2026-12-22"]]);
  assert.deepEqual(again(460), [["2026-12-29", 3, 60, "2026-12-29"]]);
  const table = (qty: number) => { const ds = structuredClone(later); upload(ds, "demand", `location,product,date,qty,kind,period_days\n${later.demand![0].location},${later.demand![0].product},2026-12-01,${qty},forecast,31`); return forecasts(ds); };
  assert.deepEqual(table(230), [["2026-12-29", 3, 30, "2026-12-22"]]);
  assert.deepEqual(table(460), [["2026-12-29", 3, 60, "2026-12-29"]]);
});
test("50: a forecast for a month that is over is left out and said", () => {
  const r = start([STOCK, csv("forecast", "Month,Item,Location,Forecast\nNov 2026,MG,Pune Plant,210\nJan 2027,MG,Pune Plant,210")]);
  assert.deepEqual(forecasts(r.dataset), [["2027-01-01", 31, 210, "2026-12-22"]]);
  assert.match(r.files.flatMap((f) => f.notes).join(" "), /A forecast is for weeks before .*22 Dec.*left out/);
});
