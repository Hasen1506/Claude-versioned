// Files as companies keep them, the last list (46, 74, 91, 95, 116, 117). Each has the case it was reported with, its
// figures worked out from the file by hand, and a check over random files: the same numbers laid out in the way the app
// always read must give the same company.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readWorkbook, type Answers } from "../scp/web/src/lib/workbook";
import { applyRows, columnsFor, readRows, tableFor } from "../scp/web/src/lib/importer";
import { parseDelimited } from "../scp/web/src/lib/tabular";
import type { Dataset } from "../scp/web/src/api/types";
import type { JsonSchema } from "../scp/web/src/api/client";
import { getJsonSchema } from "../server/examples.ts";
import { countsIn } from "../scp/web/src/lib/stockFile";
import { buildAccountingView } from "../server/engine/commercial.ts";
import { computePlanBundle } from "../server/engine/core.ts";
import { postActual } from "../server/engine/execution.ts";
import { dice } from "./golden/random.ts";

const SETS = JSON.parse(readFileSync(new URL("./fixtures/final-files.json", import.meta.url), "utf8")) as Record<string, Record<string, string>>;
const MONDAY = "2027-01-04";
const company = (start: string, workdays = [0, 1, 2, 3, 4, 5]) => ({ schema_version: "1", settings: { company_name: "T", currency: "INR", planning_start: start, horizon_days: 182, bucket: "week", week_start: 0, default_calendar: "C", default_lot_policy: "POQ", default_lot_periods: 1, working_day_fences: true },
  calendars: [{ id: "C", workdays, holidays: [] }], locations: [], products: [], location_products: [], lanes: [], production_sources: [], purchasing_sources: [], demand: [], receipts: [], history: [] }) as unknown as Dataset;
const read = (files: Record<string, string>, start = MONDAY, into: Dataset = company(start), answers: Answers = {}) =>
  readWorkbook(Object.entries(files).map(([name, text]) => ({ name, grid: parseDelimited(text) })), into, { replace: true, ...answers }, start);
const plan = (ds: Dataset) => computePlanBundle(ds as never).plan;
const planned = (ds: Dataset, kind: string) => plan(ds).orders.filter((o) => o.kind === kind).map((o) => [o.product, +o.qty.toFixed(3)]).sort();
const recipe = (ds: Dataset) => (ds.production_sources ?? []).map((s) => [s.product, s.output_qty, s.components!.map((c) => [c.product, c.qty])]);
const schema = getJsonSchema() as unknown as JsonSchema;
/** The other door: Upload on a table of the company. */
const upload = (ds: Dataset, ckey: "demand" | "receipts" | "production_sources", text: string) => {
  const kind = ckey === "production_sources" ? "bom" : "records", cols = columnsFor(schema, ckey, kind), t = tableFor(parseDelimited(text), cols, ckey, true);
  const res = readRows(t.grid, cols, ds, ckey, kind, { dayFirst: true, lines: t.lines, above: t.above, under: t.under });
  applyRows(ds, ckey, kind, res.rows, true);
  return { missing: res.missing.map((c) => c.path), problems: res.rows.flatMap((r) => r.problems) };
};

// ---- 95 ----------------------------------------------------------------------------------------------------------------
// 70 fans a week are 14 a day, Monday to Friday. The 30 in the factory leave on Monday and are in the shop on Tuesday; the
// first ones bought take 3 days, reach the factory on Thursday and the shop on Friday. Monday's 14 are late whatever is
// done, so the 30 serve Tuesday (14), Wednesday (14) and 2 of Thursday's: 14 + 12 = 26 of 210 late, and not a whole week's 70.
test("95: a week's forecast is due bit by bit", () => {
  const f = SETS["week-forecast"], k = plan(read(f, MONDAY, company(MONDAY, [0, 1, 2, 3, 4])).dataset).kpis;
  assert.deepEqual([Math.round(k.independent_demand), Math.round(k.independent_demand - k.on_time_qty)], [210, 26]);
  // under "Date" it is asked, and read as the week's total until the planner says it is that day's
  const dated = { ...f, forecast: f.forecast.replace("Week starting", "Date") }, r = read(dated);
  assert.deepEqual(r.questions.filter((q) => q.id === "forecastIs").map((q) => [q.ask, q.value]), [["Is each row of forecast a whole week's total?", "week"]]);
  assert.deepEqual(r.dataset.demand!.map((d) => d.period_days), [7, 7, 7]);
  assert.deepEqual(read(dated, MONDAY, company(MONDAY), { other: { "forecastIs|forecast": "day" } }).dataset.demand!.map((d) => d.period_days), [undefined, undefined, undefined]);
});
test("95: the same totals by any heading give the same forecast, through both doors", () => {
  const d95 = dice(95), die = (n: number) => d95.int(0, n - 1), day = (n: number) => new Date(Date.parse("2027-01-04") + n * 864e5), dmy = (d: Date) => d.toISOString().slice(0, 10).split("-").reverse().join("/");
  for (let run = 0; run < 40; run++) {
    const weeks = 2 + die(8), from = 7 * die(5), q = Array.from({ length: weeks }, () => 1 + die(400)), month = run % 2 === 1;
    const first = (i: number) => (month ? new Date(Date.UTC(2027, 1 + i, 1)) : day(from + 7 * i)), last = (i: number) => new Date(+(month ? new Date(Date.UTC(2027, 2 + i, 1)) : day(from + 7 * i + 7)) - 864e5);
    const known = q.map((n, i) => [first(i).toISOString().slice(0, 10), (+last(i) - +first(i)) / 864e5 + 1, n]), word = month ? "Month" : "Week";
    for (const head of [word, `${word} starting`, `${word} commencing`, `${word} ending`, "Date"]) {
      const at = head.endsWith("ending") ? last : first, text = `${head},Item Code,Customer,Forecast Qty\n${q.map((n, i) => `${dmy(at(i))},FAN,C1,${n}`).join("\n")}`;
      const ds = read({ ...SETS["week-forecast"], forecast: text }).dataset, seen = (d: Dataset) => d.demand!.map((x) => [x.date, x.period_days, x.qty]);
      assert.deepEqual(seen(ds), known, `${run} ${head}`);
      if (head === "Date") continue;       // a table's own date is that day unless its period says otherwise
      const up = upload(ds, "demand", text.replace("Item Code,Customer", "Product,Location"));
      assert.deepEqual([up.missing, up.problems, seen(ds)], [[], [], known], `upload ${run} ${head}`);
    }
  }
});

// ---- 91 ----------------------------------------------------------------------------------------------------------------
// 600 fans need 600 motors: 300 are in stock and 500 - 300 = 200 are still to come, so 100 are bought.
test("91: what has come already is taken off, and a closed order is over", () => {
  const f = SETS["part-received"], r = read(f);
  assert.deepEqual([r.dataset.receipts!.map((x) => x.qty), planned(r.dataset, "buy")], [[200], [["MTR", 100]]]);
  for (const head of ["GRN Qty", "Qty received", "Received"]) assert.deepEqual(read({ ...f, purchase_orders: f.purchase_orders.replace("Received Qty", head) }).dataset.receipts!.map((x) => x.qty), [200], head);
  // what is open is open, whatever has come
  assert.deepEqual(read({ ...f, purchase_orders: f.purchase_orders.replace("Order Qty", "Open Qty") }).dataset.receipts!.map((x) => x.qty), [500]);
  const state = (s: string) => read({ ...f, purchase_orders: `${f.purchase_orders.split("\n")[0]},Status\n${f.purchase_orders.split("\n")[1]},${s}` });
  for (const s of ["Closed", "CANCELLED", "Short closed", "Fully received"]) { const x = state(s); assert.deepEqual([x.dataset.receipts, x.files.find((y) => y.name === "purchase_orders")!.skipped.map((y) => y.why)], [[], [`“${s}”: nothing more is to come`]], s); }
  for (const s of ["Open", "Partially received", "Not received", "Shipped", ""]) assert.equal(state(s).dataset.receipts!.length, 1, s);
  // brought in again once it is closed, the order goes
  assert.deepEqual(read({ purchase_orders: `${f.purchase_orders.split("\n")[0]},Status\n${f.purchase_orders.split("\n")[1]},Closed` }, MONDAY, r.dataset, { replace: false }).dataset.receipts, []);
  // 600 fans of which 250 have gone: 350 are wanted
  const sent = read({ ...f, orders: f.orders.replace("Order Qty", "Order Qty,Delivered Qty").replace(",600,", ",600,250,") });
  assert.deepEqual(sent.dataset.demand!.map((d) => [d.qty, d.ordered_qty]), [[350, 600]]);
});
test("91: random orders with what has come give the company of the orders still open, through both doors", () => {
  const d91 = dice(91), die = (n: number) => d91.int(0, n - 1), f = SETS["part-received"];
  for (let run = 0; run < 60; run++) {
    const rows = Array.from({ length: 1 + die(6) }, (_, i) => { const qty = 1 + die(500); return { no: `PO${i}`, qty, got: [0, die(qty), qty][die(3)], state: ["Open", "Partially received", "Closed", "Cancelled", ""][die(5)] }; });
    const left = rows.filter((x) => x.got < x.qty && !/^C/.test(x.state)).map((x) => [x.no, x.qty - x.got]);
    const text = (sale: boolean) => `${sale ? "Sales Order No,Customer" : "PO No,Vendor"},Item Code,Order Qty,${sale ? "Dispatched Qty" : "Received Qty"},Delivery Date,Status\n${rows.map((x) => `${x.no},${sale ? "C1" : "S1"},${sale ? "FAN" : "MTR"},${x.qty},${x.got || ""},20/01/2027,${x.state}`).join("\n")}`;
    const ds = read({ ...f, purchase_orders: text(false), orders: text(true) }).dataset;
    assert.deepEqual([(ds.receipts ?? []).map((x) => [x.erp_ref, x.qty]), (ds.demand ?? []).map((x) => [x.order, x.qty])], [left, left], `run ${run}`);
    const up = upload(ds, "receipts", `id,kind,location,product,Order Qty,Received Qty,due_date,Status\n${rows.map((x) => `${x.no},purchase,P,MTR,${x.qty},${x.got || ""},20/01/2027,${x.state}`).join("\n")}`);
    assert.deepEqual([up.missing, (ds.receipts ?? []).map((x) => [x.id, x.qty])], [[], left], `upload ${run}`);
    upload(ds, "demand", `id,kind,location,product,Order Qty,Delivered Qty,date,Status\n${rows.map((x) => `${x.no},sales_order,C1,FAN,${x.qty},${x.got || ""},20/01/2027,${x.state}`).join("\n")}`);
    assert.deepEqual((ds.demand ?? []).map((x) => [x.id, x.qty, x.ordered_qty ?? x.qty]), left.map(([no, n]) => [no, n, rows.find((x) => x.no === no)!.qty]), `orders ${run}`);
  }
});

// ---- 116 and 117 --------------------------------------------------------------------------------------------------------
// 1,000 pouches of 0.1 kg are 100 kg of powder, one recipe of "Output Qty" 100: 103 kg raw and 500 g of salt. "Unit" is the
// parts' own, and says nothing of what the recipe makes. 100 pumps are one batch: 100 bodies and 800 bolts.
test("116: how much a recipe makes is in the product's unit, not the part's", () => {
  assert.deepEqual(planned(read(SETS["makes-and-unit"], "2026-12-23").dataset, "buy"), [["EMPTY", 1000], ["RAW", 103], ["SALT", 0.5]]);
});
test("117: a batch size on the first row only is for the rows below too", () => {
  assert.deepEqual(planned(read(SETS["batch-on-first-row"], "2026-12-23").dataset, "buy"), [["BODY", 100], ["BOLT", 800]]);
});
test("116, 117: random recipes with a batch column are those with it on every row and in the product's words", () => {
  const d117 = dice(117), die = (n: number) => d117.int(0, n - 1), units = [["kg", "g", 1000], ["L", "ml", 1000], ["kg", "g", 1000], ["Nos", "Nos", 1]] as const;
  for (let run = 0; run < 60; run++) {
    const makes = [{ id: "A", unit: units[die(4)][0], out: 2 + die(300) }, { id: "B", unit: units[die(4)][0], out: 2 + die(300) }];
    const parts = Array.from({ length: 4 }, (_, i) => { const [unit, small, size] = units[die(4)]; return { id: `P${i}`, unit, small, size, qty: 1 + die(200) }; });
    const lines = makes.flatMap((m, k) => parts.slice(k, 2 + 2 * k).map((c, i) => ({ m, c, first: i === 0 })));
    const files = { places: SETS["makes-and-unit"].places, products: `Item code,Item name,Unit\n${[...makes, ...parts].map((x) => `${x.id},${x.id},${x.unit}`).join("\n")}`,
      bom: `Product,Component,Qty,Unit,Output Qty\n${lines.map((l) => `${l.m.id},${l.c.id},${l.c.qty * l.c.size},${l.c.small},${l.first ? l.m.out : ""}`).join("\n")}` };
    const right = makes.map((m) => [m.id, m.out, lines.filter((l) => l.m === m).map((l) => [l.c.id, l.c.qty])]), r = read(files);
    assert.deepEqual(recipe(r.dataset), right, `run ${run}`);
    const ds = structuredClone(r.dataset); ds.production_sources = [];
    const up = upload(ds, "production_sources", files.bom.replace("Product,Component,Qty,Unit,Output Qty", "Location,Product,Component,Qty,Unit,Makes").replace(/\n/g, "\nFactory,"));
    assert.deepEqual([up.missing, up.problems, recipe(ds)], [[], [], right], `upload ${run}`);
  }
});

// ---- 46 and 74 ----------------------------------------------------------------------------------------------------------
const TWO = (a: string, b: string) => `${a}\nParent,Component,Qty,Unit\nMIX,RM,60,kg\nMIX,FL,42,kg\n${b}\nDUO,RM,48,kg\nDUO,FL,33.6,kg`;
const KG = { places: "Place,Type\nWorks,plant", products: "Item code,Item name,Unit\nMIX,Mix,kg\nDUO,Duo,kg\nRM,Raw,kg\nFL,Filler,kg" };
test("46: a batch size spread over three cells is that of the recipe below it", () => {
  const right = [["MIX", 100, [["RM", 60], ["FL", 42]]], ["DUO", 80, [["RM", 48], ["FL", 33.6]]]];
  for (const say of [(n: number) => `Batch size,${n},kg`, (n: number) => `Batch size,,${n},kg`, (n: number) => `Batch size ${n} kg`, (n: number) => `Batch size:,${n} kg`]) assert.deepEqual(recipe(read({ ...KG, bom: TWO(say(100), say(80)) }).dataset), right, say(1));
});
test("74: a count in a title is read whatever stands after it, or asked", () => {
  const files = (title: string) => ({ places: KG.places, products: "Item code,Item name,Unit\nPUMP,Pump 5 HP,Nos\nBODY,Body,Nos\nBOLT,Bolt,Nos", bom: `${title}\nProduct,Component,Qty\nPUMP,BODY,100\nPUMP,BOLT,800` });
  const d74 = dice(74), die = (n: number) => d74.int(0, n - 1), after = ["", " (5 HP)", " dt 12-12-2026", " 5 HP", " rev 3", " - 2027", " as on 12/12/2026", " [monoblock]", " in cast iron"], before = ["BOM for ", "Parts for ", "Batch size: ", "Material for "];
  for (const title of ["BOM for 100 pumps (5 HP)", "BOM for 100 nos pump", "BOM for 100 pumps dt 12-12-2026"]) assert.deepEqual(recipe(read(files(title)).dataset), [["PUMP", 100, [["BODY", 100], ["BOLT", 800]]]], title);
  for (let run = 0; run < 80; run++) {
    const n = 2 + die(99), title = `${before[die(4)]}${n} ${["pumps", "nos pump", "Nos", "sets"][die(4)]}${after[die(after.length)]}`, r = read(files(title));
    assert.equal(r.dataset.production_sources![0].output_qty, n, title);
  }
  // a name the product doesn't have is asked about, never read as 1 in silence; a size is no count
  const ask = (title: string) => read(files(title)).questions.filter((q) => q.id === "batch").length;
  assert.deepEqual(["BOM for 100 centrifugal pieces", "BOM for 5 HP pump", "BOM for 3 phase pump"].map(ask), [1, 0, 0]);
});

// 72: the rest. A total by the name of what it adds up is no item, "Overall" and "Colgate Total" are one when the numbers say so.
const TOTALS = ["Page Total", "Factory Total", "Total for Factory", "Overall", "Sum", "Plant-wise Total", "Total of Pune Plant", "MG Total", "Warehouse Sub Total", "Overall:", "Sum Total"];
test("72: page, factory and overall totals are no items", () => {
  for (const name of TOTALS) {
    const r = read({ "stock.csv": `Item,Plant,Qty\nMG,Pune Plant,10\nTS,Pune Plant,25\n${name},,35` });
    assert.deepEqual(r.dataset.products!.map((p) => p.id), ["MG", "TS"], name);
    assert.match(r.files[0].skipped[0].why, /total/i, name);
  }
  // items with such names: their number is no sum of the rows above
  for (const name of ["Overall", "Colgate Total", "Overall XL", "Factory Lamp", "Page Marker", "Total for Men"])
    assert.equal(read({ "stock.csv": `Item,Plant,Qty\nMG,Pune Plant,10\nTS,Pune Plant,25\n${name},Pune Plant,60` }).dataset.products!.length, 3, name);
});
test("72: 150 random sheets with totals under each plant and at the end: the items and their stock are what was written", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), rows = ["Item,Plant,Qty"], want = new Map<string, number>();
    let all = 0;
    for (const plant of ["Pune", "Delhi", "Goa"].slice(0, d.int(1, 3))) {
      let part = 0;
      for (let k = 0; k < d.int(2, 5); k++) { const id = `${plant[0]}-${k}`, q = d.int(1, 400); rows.push(`${id},${plant},${q}`); want.set(id, q); part += q; }
      if (d.chance(0.7)) rows.push(`${d.pick([`${plant} Total`, `Total for ${plant}`, "Page Total", "Sub-Total", "Overall"])},,${part}`);
      all += part;
    }
    rows.push(`${d.pick(TOTALS.filter((x) => !/MG|Pune/.test(x)))},,${all}`);
    const { dataset } = read({ "stock.csv": rows.join("\n") });
    assert.deepEqual(Object.fromEntries(dataset.location_products!.map((l) => [l.product, l.on_hand])), Object.fromEntries(want), `sheet ${seed}\n${rows.join("\n")}`);
  }
});

test("107: a discount in percent comes off the price beside it", () => {
  // 10 at 100 less 10 % is 90 each; the second line has none; under "Discount" alone 5% says so in the cell; an amount of money is not a percentage
  const orders = (head: string, a: string, b: string) => read({ "sales orders.csv": `SO No,Customer,Item,Qty,Unit Price,${head},Due Date\nSO1,Shop,Kettle,10,100,${a},2027-01-15\nSO2,Shop,Kettle,4,100,${b},2027-01-15\n` });
  const got = (r: ReturnType<typeof read>) => (r.dataset.demand ?? []).map((d) => [d.price, d.discount ?? 0]);
  assert.deepEqual(got(orders("Discount %", "10", "")), [[90, 0.1], [100, 0]]);
  assert.deepEqual(got(orders("Disc%", "12.5", "0")), [[87.5, 0.125], [100, 0]]);
  assert.deepEqual(got(orders("Discount", "5%", "")), [[95, 0.05], [100, 0]]);
  assert.deepEqual(got(orders("Discount %", "0.5", "0")), [[99.5, 0.005], [100, 0]], "half a percent");
  const money = orders("Discount", "50", "");
  assert.deepEqual(got(money), [[100, 0], [100, 0]]); assert.ok(money.files[0].ignored.includes("Discount"));
  const bought = read({ "purchase orders.csv": "PO No,Supplier,Item,Qty,Rate,Discount %,Due Date\nPO1,Steelco,Coil,20,50,4,2027-01-15\n" }).dataset;
  assert.equal(bought.receipts![0].price, 48);
});
test("107: random order files with a discount give the company of the same file with the net price written out", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), rows = Array.from({ length: d.int(1, 8) }, (_, i) => ({ no: `SO${i + 1}`, item: `I${d.int(1, 3)}`, qty: d.int(1, 40), price: d.int(1, 50) * 10, off: d.pick([0, 5, 10, 25]) }));
    if (!rows.some((r) => r.off)) rows[0].off = 5;
    const sheet = (net: boolean) => read({ "sales orders.csv": `SO No,Customer,Item,Qty,Unit Price${net ? "" : ",Discount %"},Due Date\n${rows.map((r) => `${r.no},Shop,${r.item},${r.qty},${net ? (r.price * (100 - r.off)) / 100 : `${r.price},${r.off}`},2027-01-15`).join("\n")}\n` })
      .dataset.demand!.map((x) => [x.id, x.product, x.qty, x.price]);
    assert.deepEqual(sheet(false), sheet(true), `file ${seed}`);
  }
});

test("107: a stock file is a count of its day, and what the books opened with stays", () => {
  // 50 at 100 when the books began; 10 left on the 5th; the file of the 6th says 45: 5 more than booked. A new product's stock is its opening stock.
  const ds = { ...company(MONDAY), locations: [{ id: "P", name: "P", type: "plant" }], products: [{ id: "A", name: "A", type: "FG", standard_cost: 100 }, { id: "B", name: "B", type: "FG", standard_cost: 10 }],
    location_products: [{ location: "P", product: "A", on_hand: 40 }], movements: [{ id: "MOV-00001", type: "issue", date: "2027-01-05", location: "P", product: "A", qty: 10, stock_type: "unrestricted", note: "", final: false }] } as unknown as Dataset;
  const next = readWorkbook([{ name: "stock", grid: parseDelimited("Item,Plant,Stock\nA,P,45\nB,P,7\n") }], ds, { moveStart: false }, "2027-01-06").dataset;
  const c = countsIn(ds, next);
  assert.deepEqual([c.counts, c.date], [[{ location: "P", product: "A", qty: 45 }], "2027-01-05"]);
  const r = postActual(c.dataset as never, { action: "count", counts: c.counts, date: c.date } as never);
  assert.ok(r.report.ok, r.report.message);
  const books = buildAccountingView(r.dataset as never), on = (a: string) => books.balances.find((b) => b.account === a)?.balance ?? 0;
  assert.deepEqual([on("3100"), on("1400"), on("5210")], [-(50 * 100 + 7 * 10), 45 * 100 + 7 * 10, -500]);
  assert.deepEqual(books.checks.filter((x) => !x.ok), []);
  assert.equal(countsIn({ ...ds, movements: [] }, next).counts.length, 0);   // before the books begin, the file is the opening stock
});
