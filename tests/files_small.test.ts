// The small faults in files that were left for after the merge (1 to 5): what is still to come of an order, a total row
// with its unit, a title in the part's own column, a part called "... Total", and a parts list with merged cells. The
// figures are worked out from the file by hand; both ways in are read, "Bring in files" and Upload on a table.
import test from "node:test";
import assert from "node:assert/strict";
import { readWorkbook } from "../scp/web/src/lib/workbook";
import { applyRows, columnsFor, readRows, tableFor } from "../scp/web/src/lib/importer";
import { parseDelimited } from "../scp/web/src/lib/tabular";
import type { Dataset } from "../scp/web/src/api/types";
import type { JsonSchema } from "../scp/web/src/api/client";
import { getJsonSchema } from "../server/examples.ts";
import { dice } from "./golden/random.ts";

const schema = getJsonSchema() as unknown as JsonSchema;
const item = (id: string, name: string, type: string) => ({ id, name, type, base_uom: "EA" });
const company = (full = false) => ({ schema_version: "1", settings: { company_name: "T", currency: "INR", planning_start: "2027-01-04", horizon_days: 182, bucket: "week", week_start: 0, default_calendar: "C", default_lot_policy: "POQ",
  calendars: [{ id: "C", workdays: [0, 1, 2, 3, 4, 5], holidays: [] }] },
locations: full ? [{ id: "W", name: "Works", type: "plant" }, { id: "W2", name: "Works 2", type: "plant" }, { id: "SUP", name: "Bharat Steels", type: "supplier" }] : [],
products: full ? [item("FAN", "Ceiling Fan", "FG"), item("PUMP", "Water Pump", "FG"), item("BOLT", "Bolt", "RM"), item("SEAL", "Seal", "RM"), item("NUT", "Nut", "RM"), item("KT", "Kit Total", "RM")] : [],
location_products: [], lanes: [], production_sources: [], purchasing_sources: [], demand: [], receipts: [], history: [] }) as unknown as Dataset;
const read = (files: Record<string, string>) => readWorkbook(Object.entries(files).map(([name, text]) => ({ name, grid: parseDelimited(text) })), company(), { replace: true }, "2027-01-04");
const upload = (ckey: "demand" | "receipts" | "production_sources", text: string) => {
  const ds = company(true), kind = ckey === "production_sources" ? "bom" : "records", cols = columnsFor(schema, ckey, kind);
  const t = tableFor(parseDelimited(text), cols, ckey, true, (x) => ds.products!.some((p) => [p.id, p.name].some((n) => n?.toLowerCase() === x.toLowerCase())));
  const res = readRows(t.grid, cols, ds, ckey, kind, { dayFirst: true, lines: t.lines, above: t.above, under: t.under });
  applyRows(ds, ckey, kind, res.rows, true);
  return ds;
};
const recipes = (ds: Dataset) => (ds.production_sources ?? []).map((s) => [s.product, s.output_qty ?? 1, s.components!.map((c) => [c.product, c.qty])]);

// ---- 1 -----------------------------------------------------------------------------------------------------------------
// 500 ordered, 200 have come, 300 are still to come. Only the 300 are stock to expect.
const OPEN = ["Pending", "Balance", "Balance to Receive", "Pending PO Qty", "Yet to Receive", "Undelivered Qty", "Balance Qty to Receive", "Pending (Nos)", "Qty yet to be received", "Not Yet Received"];
test("1: 500 ordered and 300 pending are 300 to come, by any of its headings", () => {
  for (const head of OPEN) {
    const po = `PO No,Supplier,Item Code,Location,Order Qty,${head},Due Date\nPO1,SUP,BOLT,W,500,300,20/01/2027\nPO2,SUP,BOLT,W,80,80,21/01/2027`;
    assert.deepEqual(read({ purchases: po }).dataset.receipts!.map((r) => r.qty), [300, 80], head);
    assert.deepEqual(upload("receipts", po).receipts!.map((r) => r.qty), [300, 80], head);
    // with what has come beside it, that is not taken off once more
    const both = `PO No,Supplier,Item Code,Location,Order Qty,Received Qty,${head},Due Date\nPO1,SUP,BOLT,W,500,200,300,20/01/2027`;
    assert.deepEqual(read({ purchases: both }).dataset.receipts!.map((r) => r.qty), [300], head);
    assert.deepEqual(upload("receipts", both).receipts!.map((r) => r.qty), [300], head);
  }
});
test("1: of a customer's order the rest has gone, and counts against the forecast", () => {
  for (const head of ["Pending", "Balance to Dispatch", "Pending SO Qty", "Undelivered Qty"]) {
    const so = (place: string) => `Order No,${place},Item Code,Order Qty,${head},Due Date\nSO1,W,FAN,500,300,20/01/2027`;
    assert.deepEqual(read({ orders: so("Customer") }).dataset.demand!.map((d) => [d.qty, d.ordered_qty]), [[300, 500]], head);
    assert.deepEqual(upload("demand", so("Location")).demand!.map((d) => [d.qty, d.ordered_qty]), [[300, 500]], head);
  }
});
test("1: words, money and other days under such a heading change no quantity", () => {
  const po = (head: string, cell: string) => read({ purchases: `PO No,Supplier,Item Code,Order Qty,${head},Due Date\nPO1,SUP,BOLT,500,${cell},20/01/2027` }).dataset.receipts!.map((r) => r.qty);
  assert.deepEqual([po("Pending", "Yes"), po("Balance", "21500"), po("Order Value,Balance", "9000,400"), po("Pending Days", "12"), po("Pending Amount", "300")], [[500], [500], [500], [500], [500]]);
});
test("1: a dash, Nil or 0 in what is pending is nothing to come, and the page says so", () => {
  // 500 and 80 ordered. Of the first 300 are still to come, of the second nothing: "-" is how Excel's accounting format shows 0
  for (const head of ["Pending", "Balance", "Pending Qty", "Pending Nos", "PO Balance", "Balance Nos", "Pending PO"]) for (const none of ["-", " - ", "Nil", "0"]) {
    const po = (a: string) => `PO No,Supplier,Item Code,Location,Order Qty,${head},Due Date\nPO1,SUP,BOLT,W,500,${a},20/01/2027\nPO2,SUP,BOLT,W,80,${none},21/01/2027`;
    const r = read({ purchases: po("300") });
    assert.deepEqual(r.dataset.receipts!.map((x) => x.qty), [300], `${head} ${none}`);
    assert.deepEqual(r.files[0].skipped, [{ line: 3, why: `“${head}” is ${none.trim()}: nothing more is to come` }]);
    assert.deepEqual(upload("receipts", po("300")).receipts!.map((x) => x.qty), [300], `${head} ${none}`);
    assert.deepEqual((read({ purchases: po(none) }).dataset.receipts ?? []).map((x) => x.qty), [], `all ${head} ${none}`);
    assert.deepEqual(upload("receipts", po(none)).receipts!.map((x) => x.qty), [], `all ${head} ${none}`);
  }
});
test("1: one cell that can't be right is that row's own matter", () => {
  // three orders of 500: 300 and 200 pending; the third says 600, or "TBC"
  const po = (cell: string) => read({ purchases: `PO No,Supplier,Item Code,Order Qty,Pending,Due Date\nPO1,SUP,BOLT,500,300,20/01/2027\nPO2,SUP,BOLT,500,200,21/01/2027\nPO3,SUP,BOLT,500,${cell},22/01/2027` });
  assert.deepEqual(po("600").dataset.receipts!.map((r) => r.qty), [300, 200, 600]);
  assert.deepEqual([po("TBC").dataset.receipts!.map((r) => r.qty), po("TBC").files[0].skipped], [[300, 200], [{ line: 4, why: "quantity “TBC” is not a number" }]]);
  // a balance above what was ordered is money, whatever the paid ones say
  const paid = read({ purchases: "PO No,Supplier,Item Code,Order Qty,Balance,Due Date\nPO1,SUP,BOLT,500,0,20/01/2027\nPO2,SUP,BOLT,500,-,21/01/2027\nPO3,SUP,BOLT,500,21500,22/01/2027" });
  assert.deepEqual(paid.dataset.receipts!.map((r) => r.qty), [500, 500, 500]);
});

// ---- 2 -----------------------------------------------------------------------------------------------------------------
test("2: a “Tot.” row with its unit is no item", () => {
  const stock = (row: string) => read({ stock: `Item Code,Description,Stock Qty,UOM\nFAN,Ceiling Fan,100,Nos\nBOLT,Bolt,50,Nos\n${row}` }).dataset.location_products!.map((x) => [x.product, x.on_hand]);
  for (const row of ["Tot.,,150,Nos", "Tot,,150,Nos", "Grand Tot.,,150,Nos", "C/F,,150,Nos", ",Tot.,150,Nos"]) assert.deepEqual(stock(row), [["FAN", 100], ["BOLT", 50]], row);
  // an overall is something people wear: with a unit beside it the list has 30 of them
  assert.deepEqual(stock("Overall,,30,Nos"), [["FAN", 100], ["BOLT", 50], ["Overall", 30]]);
});

// ---- 3 -----------------------------------------------------------------------------------------------------------------
// 400 bolts and 100 seals for a hundred pumps are 4 and 1 for one. Read without the title it was 400 for one.
const TWO = "Component,Qty,UOM,Product\nBOLT,4,Nos,FAN\nNUT,2,Nos,FAN\nWater Pump,100,Nos,\nBOLT,400,Nos,PUMP\nSEAL,100,Nos,PUMP";
test("3: “Water Pump | 100 | Nos” in three cells above the pump's rows says what they are for", () => {
  const right = [["FAN", 1, [["BOLT", 4], ["NUT", 2]]], ["PUMP", 100, [["BOLT", 400], ["SEAL", 100]]]];
  assert.deepEqual(recipes(read({ bom: TWO }).dataset), right);
  assert.deepEqual(recipes(upload("production_sources", TWO)), right);
});
test("3: the title in the product's own column, by name, above rows that have its code", () => {
  // 400 bolts for a hundred pumps are 4 for one
  const items = "Item Code,Name,Type\nPM,Water Pump,FG\nFAN,Ceiling Fan,FG\nB8,Bolt,RM\nNUT,Nut,RM", one = "Product,Component,Qty,Unit\nWater Pump,100,Nos,\nPM,B8,400,Nos";
  assert.deepEqual(recipes(read({ items, bom: one }).dataset), [["PM", 100, [["B8", 400]]]]);
  const two = "Product,Component,Qty,Unit\nFAN,NUT,3,Nos\nWater Pump,100,Nos,\nPM,B8,400,Nos\nPM,NUT,200,Nos";
  assert.deepEqual(recipes(read({ items, bom: two }).dataset), [["FAN", 1, [["NUT", 3]]], ["PM", 100, [["B8", 400], ["NUT", 200]]]]);
  const upl = "Product,Component,Qty,Unit\nWater Pump,100,Nos,\nPUMP,BOLT,400,Nos";
  assert.deepEqual(recipes(upload("production_sources", upl)), [["PUMP", 100, [["BOLT", 400]]]]);
  // the title of another product may not be about this one: it is read as for one, and the page asks
  const other = read({ items, bom: "Product,Component,Qty,Unit\nCeiling Fan,100,Nos,\nPM,B8,4,Nos" });
  assert.deepEqual(recipes(other.dataset), [["PM", 1, [["B8", 4]]]]);
  assert.ok(other.questions.some((q) => q.id === "batch" && q.subject === "PM"));
});
test("3: with merged cells a part that has its own recipe next stays a part", () => {
  // two pumps go into a cooler, and a pump has 4 bolts: no recipe here is for two
  const text = "Component,Qty,UOM,Product\nBLADE,1,Nos,COOLER\nPUMP,2,Nos,\nBOLT,4,Nos,PUMP\nSEAL,1,Nos,";
  assert.deepEqual(recipes(read({ bom: text }).dataset), [["COOLER", 1, [["BLADE", 1], ["PUMP", 2]]], ["PUMP", 1, [["BOLT", 4], ["SEAL", 1]]]]);
});

// ---- 4 -----------------------------------------------------------------------------------------------------------------
test("4: a part called “Kit Total” stays in the recipe, also with as many as the rows above have", () => {
  // 2 bolts + 1 seal = 3, and there are 3 kits
  const items = "Item Code,Name,Type\nPUMP,Water Pump,FG\nBOLT,Bolt,RM\nSEAL,Seal,RM\nKT,Kit Total,RM", bom = (last: string) => `Product,Component,Qty\nPUMP,BOLT,2\nPUMP,SEAL,1\nPUMP,${last}`;
  const right = [["PUMP", 1, [["BOLT", 2], ["SEAL", 1], ["KT", 3]]]];
  assert.deepEqual(recipes(read({ items, bom: bom("Kit Total,3") }).dataset), right);
  assert.deepEqual(recipes(upload("production_sources", bom("Kit Total,3"))), right);
  // what no list knows and adds up the rows above is still a total, and the page names its row
  const other = read({ items, bom: bom("Fasteners Total,3") });
  assert.deepEqual(recipes(other.dataset), [["PUMP", 1, [["BOLT", 2], ["SEAL", 1]]]]);
  assert.deepEqual(other.files.find((f) => f.kind === "parts")!.skipped, [{ line: 4, why: "a total of the rows above" }]);
});

// ---- 5 -----------------------------------------------------------------------------------------------------------------
test("5: with the product on the first row of each recipe, all its parts are read", () => {
  const text = "Plant,Product,Component,Qty\nW2,PUMP,BOLT,2\n,,SEAL,1\n,,NUT,4\nW2,FAN,BOLT,3\n,,NUT,5", right = [["PUMP", 1, [["BOLT", 2], ["SEAL", 1], ["NUT", 4]]], ["FAN", 1, [["BOLT", 3], ["NUT", 5]]]];
  const r = read({ bom: text }), file = r.files[0];
  assert.deepEqual([recipes(r.dataset), r.dataset.production_sources!.map((s) => s.location), file.used, file.skipped], [right, ["W2", "W2"], 5, []]);
  assert.ok(file.notes.some((n) => n.includes("first row of each recipe")));
  const u = upload("production_sources", text);
  assert.deepEqual([recipes(u), u.production_sources!.map((s) => s.location)], [right, ["W2", "W2"]]);
});
test("5: one empty product in a list that names it on every row is not guessed", () => {
  const r = read({ bom: "Product,Component,Qty\nPUMP,BOLT,2\nPUMP,SEAL,1\n,NUT,4\nFAN,BOLT,3\nFAN,NUT,5" });
  assert.deepEqual(recipes(r.dataset), [["PUMP", 1, [["BOLT", 2], ["SEAL", 1]]], ["FAN", 1, [["BOLT", 3], ["NUT", 5]]]]);
  assert.deepEqual(r.files[0].skipped, [{ line: 4, why: "no product or part" }]);
});
test("3 and 5: random recipes give the same company with merged cells, and with a title over each", () => {
  const d = dice(35), die = (n: number) => d.int(0, n - 1);
  for (let run = 0; run < 150; run++) {
    const list = ["FAN", "PUMP", "MOTOR", "PANEL"].slice(0, 2 + die(3)).map((name, k) => ({ name, parts: Array.from({ length: 2 + die(4) }, (_, i) => [`P${k}${i}`, 1 + die(9)] as const) }));
    const right = list.map((x) => [x.name, 1, x.parts.map((p) => [...p])]);
    const rows = (all: boolean) => "Component,Qty,UOM,Product\n" + list.flatMap((x) => x.parts.map(([c, q], i) => `${c},${q},Nos,${all || i === 0 ? x.name : ""}`)).join("\n");
    assert.deepEqual(recipes(read({ bom: rows(true) }).dataset), right);
    assert.deepEqual(recipes(read({ bom: rows(false) }).dataset), right, rows(false));
    // the same recipes for a hundred each, with their titles in the part's column
    for (const all of [true, false]) {
      const titled = "Component,Qty,UOM,Product\n" + list.flatMap((x) => [`${x.name},100,Nos,`, ...x.parts.map(([c, q], i) => `${c},${q * 100},Nos,${all || i === 0 ? x.name : ""}`)]).join("\n");
      assert.deepEqual(recipes(read({ bom: titled }).dataset), list.map((x) => [x.name, 100, x.parts.map(([c, q]) => [c, q * 100])]), titled);
    }
  }
});
