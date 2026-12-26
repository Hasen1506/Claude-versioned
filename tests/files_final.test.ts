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
import { purchaseLines } from "../server/engine/purchases.ts";
import { toBill } from "../server/engine/selling.ts";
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
  assert.deepEqual([Math.round(k.independent_demand), Math.round(k.independent_demand - k.on_time_qty)], [210, 40]);
  // 14 a day from Mon 4 to Fri 8 Jan. The first 30 come on Tue 5: 14 for the 4th (late), 14 for the 5th, 2 of the 14 for the 6th. The rest comes on Fri 8: 12 and the 14 of the 7th are late, those of the 8th are not. 14 + 12 + 14 = 40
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
  for (const title of ["BOM for 100 pumps (5 HP)", "BOM for 100 pumps dt 12-12-2026"]) assert.deepEqual(recipe(read(files(title)).dataset), [["PUMP", 100, [["BODY", 100], ["BOLT", 800]]]], title);
  for (let run = 0; run < 80; run++) {
    const n = 2 + die(99), title = `${before[die(4)]}${n} ${["pumps", "nos pump", "Nos", "sets"][die(4)]}${after[die(after.length)]}`, asked = /nos in /i.test(title) || (/nos (pump|5 HP)/i.test(title) && 100 % n > 0);
    // "7 nos pump" can be seven pumps or a set for seven: that is asked, and the answer is what counts. Not when all goes in by that number: 100 and 800 for 50 pumps
    assert.equal(read(files(title)).questions.filter((q) => q.id === "batch").length, asked ? 1 : 0, title);
    assert.equal(read(files(title), MONDAY, undefined, asked ? { other: { "batch|PUMP": String(n) } } : {}).dataset.production_sources![0].output_qty, n, title);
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

// ---- the last list, 130 to 133 -------------------------------------------------------------------------------------------
const DEC23 = "2026-12-23", wanted = (ds: Dataset) => ds.demand!.map((d) => d.qty).reduce((a, b) => a + b, 0);
// 100 "Order Received" and 50 "Confirmed", none in stock and none gone: 150 are wanted, and 150 are bought.
test("130: a customer's order that has been received, paid ahead or made is still to be delivered", () => {
  const f = SETS["order-received"], ds = read(f, DEC23).dataset;
  assert.deepEqual([wanted(ds), planned(ds, "buy").reduce((t, x) => t + (x[1] as number), 0)], [150, 150]);
  const by = (state: string) => wanted(read({ ...f, "sales_orders.csv": f["sales_orders.csv"].replace("Order Received", state) }, DEC23).dataset);
  for (const state of ["PO Received", "Received", "Advance received", "Production completed", "Partly shipped", "Open"]) assert.equal(by(state), 150, state);
  for (const state of ["Delivered", "Shipped", "Dispatched", "Invoiced", "Closed", "Cancelled"]) assert.equal(by(state), 50, state);
  const up = upload(ds, "demand", "id,kind,location,product,Order Qty,date,Status\nX1,sales_order,ABC Traders,FAN,30,20/01/2027,Order Received");
  assert.deepEqual([up.missing, up.problems, ds.demand!.find((d) => d.id === "X1")?.qty], [[], [], 30]);
});
// 500 are wanted and 500 are on order. The supplier has shipped 300: they are on their way and not in the stock of 0. 500 come, nothing is bought.
test("131: what a supplier has shipped is still to come, what a customer was shipped has gone", () => {
  const f = SETS["shipped-by-supplier"];
  for (const head of ["Shipped Qty", "Dispatched Qty", "Qty Shipped"]) {
    const ds = read({ ...f, "open_po.csv": f["open_po.csv"].replace("Shipped Qty", head) }, DEC23).dataset;
    assert.deepEqual([ds.receipts!.map((r) => r.qty), planned(ds, "buy")], [[500], []], head);
    const up = upload(ds, "receipts", `id,kind,location,product,Order Qty,${head},due_date\nX1,purchase,Factory,FAN,500,300,20/01/2027`);
    assert.deepEqual([up.missing, up.problems, ds.receipts!.find((r) => r.id === "X1")?.qty], [[], [], 500], head);
    // 300 of a customer's 500 have gone: 200 are left
    const sold = read({ ...f, "sales_orders.csv": f["sales_orders.csv"].replace("Order Qty", `Order Qty,${head}`).replace(",500,", ",500,300,") }, DEC23).dataset;
    assert.equal(wanted(sold), 200, `sold, ${head}`);
  }
  // 300 received are here: 200 are still to come
  assert.deepEqual(read({ ...f, "open_po.csv": f["open_po.csv"].replace("Shipped", "Received") }, DEC23).dataset.receipts!.map((r) => r.qty), [200]);
});
// 100 panels, each with 2 contactors and 3 MCBs: 200 and 300. That the panel is for 2 motors is its name.
test("132: a count with a name after it is asked about", () => {
  const f = SETS["panel-for-2-motors"], r = read(f, DEC23), asked = (x: typeof r) => x.questions.filter((q) => q.id === "batch").map((q) => q.value);
  assert.deepEqual([planned(r.dataset, "buy"), asked(r)], [[["CONT", 200], ["MCB", 300]], ["1"]]);
  assert.deepEqual(planned(read(f, DEC23, undefined, { other: { "batch|PANEL": "2" } }).dataset, "buy"), [["CONT", 100], ["MCB", 150]]);   // it was a recipe of two after all
  // a set of 24 pieces has 1 plate in it here: 10 sets, 10 plates
  const set = read({ "BOM for 24 pcs dinner set.csv": "Product,Component,Qty\nSET,PLATE,1", "products.csv": "Item Code,Item Name,Unit\nSET,Dinner set,Nos\nPLATE,Plate,Nos",
    "places.csv": f["places.csv"], "routes.csv": f["routes.csv"], "sales_orders.csv": f["sales_orders.csv"].replace("PANEL,100", "SET,10"), "stock.csv": "Item Code,Location,Stock\nPLATE,Factory,0", "suppliers.csv": "Item Code,Supplier,Price,Lead time days\nPLATE,Kovai Motors,150,5" }, DEC23);
  assert.deepEqual([planned(set.dataset, "buy"), asked(set)], [[["PLATE", 10]], ["1"]]);
  // nothing after the count: it is how many the recipe makes, and nothing is asked
  const batch = read({ ...f, "BOM Control panel for 2 nos motor.csv": "", "BOM for 2 nos.csv": f["BOM Control panel for 2 nos motor.csv"] }, DEC23);
  assert.deepEqual([planned(batch.dataset, "buy"), asked(batch)], [[["CONT", 100], ["MCB", 150]], []]);
});
// 60 of 100 at Rs 480 are delivered in the app and not billed: 60 x 480 = 28,800 to bill. A file then says all 100 have gone. Nothing more is to be delivered, and the 28,800 are still to bill.
test("133: goods delivered here and not billed stay to be billed when a file says the order is over", () => {
  const f = SETS["order-received"], orders = "Order No,Customer,Item Code,Order Qty,Price,Due Date\nSO1,ABC Traders,FAN,100,480,20/01/2027", stock = f["stock.csv"].replace(",0", ",60");
  const ds0 = read({ ...f, "sales_orders.csv": orders, "stock.csv": stock }, DEC23).dataset, id = ds0.demand![0].id!, went = postActual(ds0 as never, { action: "deliver", order: id, qty: 60, ship_from: ds0.locations.find((l) => l.type === "plant")!.id, date: DEC23 } as never);
  assert.ok(went.report.ok, went.report.message);
  const bill = (ds: Dataset) => toBill(ds as never).map((b) => [b.order, b.qty, b.value]);
  assert.deepEqual(bill(went.dataset as never), [[id, 60, 28800]]);
  for (const says of ["Delivered Qty\nSO1,ABC Traders,FAN,100,480,20/01/2027,100", "Status\nSO1,ABC Traders,FAN,100,480,20/01/2027,Delivered", "Status\nSO1,ABC Traders,FAN,100,480,20/01/2027,Closed"]) {
    const r = read({ "sales_orders.csv": `Order No,Customer,Item Code,Order Qty,Price,Due Date,${says}` }, DEC23, structuredClone(went.dataset) as never, { replace: false }).dataset;
    assert.deepEqual([r.demand, bill(r), planned(r, "buy")], [[], [[id, 60, 28800]], []], says);
  }
  // Bought: 60 of 100 have come in the app, and a file says the order is closed. The 60 are still to be billed, and no more are to come.
  const b0 = read({ ...SETS["shipped-by-supplier"], "open_po.csv": "PO No,Vendor,Item Code,Order Qty,Delivery Date\nPO1,Kovai Motors,FAN,100,08/01/2027" }, DEC23).dataset, came = postActual(b0 as never, { action: "receive", order: "PO1", qty: 60, date: DEC23 } as never);
  assert.ok(came.report.ok, came.report.message);
  const b = read({ "open_po.csv": "PO No,Vendor,Item Code,Order Qty,Delivery Date,Status\nPO1,Kovai Motors,FAN,100,08/01/2027,Closed" }, DEC23, structuredClone(came.dataset) as never, { replace: false }).dataset, line = purchaseLines(b as never).get("PO1");
  assert.deepEqual([b.receipts, line?.received, line?.open], [[], 60, 0]);
  assert.deepEqual(buildAccountingView(b as never).checks.filter((c) => !c.ok), []);
});

// ---- the last three before the merge ---------------------------------------------------------------------------------------
// "Carton for 12 bottles" reads like a recipe's title, but a stock list has no recipes: all three rows are stock.
test("a product named like a recipe's title keeps its row in a stock list", () => {
  const files = { "places.csv": "Place,Type\nFactory,plant", "stock.csv": "Item Name,Stock,Unit\nBottle,500,Nos\nCarton for 12 bottles,900,Nos\nCap,700,Nos" }, r = read(files, DEC23);
  const name = new Map(r.dataset.products!.map((p) => [p.id, p.name || p.id]));
  assert.deepEqual(r.dataset.location_products!.map((x) => [name.get(x.product), x.on_hand]), [["Bottle", 500], ["Carton for 12 bottles", 900], ["Cap", 700]]);
  assert.deepEqual(r.files.flatMap((f) => f.skipped), []);
});
// 100 are wanted and 100 are on order. The supplier has the order, the advance or the goods made, or has sent the invoice: the 100 are still to come and
// nothing is bought. Once they are received, or the order is completed, they are in the stock of 0 and gone: 100 are bought.
test("a purchase order the supplier has received, been paid for or made is still to come", () => {
  const f = SETS["order-received"], orders = "Order No,Customer,Item Code,Order Qty,Due Date\nSO1,ABC Traders,FAN,100,20/01/2027";
  const by = (state: string) => { const ds = read({ ...f, "sales_orders.csv": orders, "open_po.csv": `PO No,Vendor,Item Code,Order Qty,Delivery Date,Status\nPO1,Kovai Motors,FAN,100,08/01/2027,${state}` }, DEC23).dataset; return [(ds.receipts ?? []).map((r) => r.qty), planned(ds, "buy")]; };
  for (const state of ["PO Received", "Order Received", "Production completed", "Advance received", "Invoice received", "order  received"]) assert.deepEqual(by(state), [[100], []], state);
  for (const state of ["Received", "Goods received", "Completed", "PO received - goods received", "Closed", "Cancelled"]) assert.deepEqual(by(state), [[], [["FAN", 100]]], state);
  const ds = read({ ...f, "sales_orders.csv": orders }, DEC23).dataset, up = upload(ds, "receipts", "id,kind,location,product,Order Qty,due_date,Status\nX1,purchase,Factory,FAN,30,20/01/2027,PO Received");
  assert.deepEqual([up.missing, up.problems, ds.receipts!.find((r) => r.id === "X1")?.qty], [[], [], 30]);
});

// ---- 145: the rest of the files ------------------------------------------------------------------------------------------------
// 100 ordered, 30 shipped. Of a customer's order 70 are still to go. What a supplier has shipped is still to come: 100. What has been received is here: 70.
test("145: the quantity of an order is what was ordered, whatever it is called and wherever the shipped one stands", () => {
  const places = "Place,Type\nFactory,plant\nABC,customer\nKOV,supplier", products = "Item Code,Item Name,Unit\nFAN,Fan,Nos";
  const both = (kind: "demand" | "receipts", heads: string) => {
    const [a, b] = heads.split(","), row = [a, b].map((h) => (/ship|dispatch|deliver|receiv/i.test(h) ? 30 : 100)), sells = kind === "demand";
    const start = read({ places, products, [sells ? "sales_orders" : "open_po"]: `${sells ? "Order No,Customer" : "PO No,Vendor"},Item Code,${heads},Due Date\nO1,${sells ? "ABC" : "KOV"},FAN,${row},2027-01-20` }).dataset;
    const ds = read({ places, products }).dataset, up = upload(ds, kind, `id,kind,location,product,${heads},${sells ? "date" : "due_date"}\nO1,${sells ? "order,ABC" : "purchase,Factory"},FAN,${row},2027-01-20`);
    assert.deepEqual([up.missing, up.problems], [[], []], heads);
    return [start[kind]!.map((x) => x.qty), ds[kind]!.map((x) => x.qty)];
  };
  for (const ordered of ["Ordered Qty", "Order Qty", "Qty Ordered", "Ordered Quantity", "Booked Qty", "PO Qty"]) for (const gone of ["Shipped Qty", "Qty Shipped", "Dispatched Qty"]) for (const heads of [`${ordered},${gone}`, `${gone},${ordered}`]) {
    assert.deepEqual(both("demand", heads), [[70], [70]], heads);
    assert.deepEqual(both("receipts", heads), [[100], [100]], heads);
  }
  assert.deepEqual(both("receipts", "Ordered Qty,Received Qty"), [[70], [70]]);
  // the only number there is, is the one
  assert.deepEqual(read({ places, products, sales_orders: "Order No,Customer,Item Code,Shipped Qty,Due Date\nO1,ABC,FAN,30,2027-01-20" }).dataset.demand!.map((x) => x.qty), [30]);
});
// 100 wanted, none in stock. An order that is completed needs nothing; one whose goods are only made, packed or tested still has to go, and a payment is no delivery.
test("145: a customer's order that is completed is over, one that is only made is not", () => {
  const f = SETS["order-received"], left = (state: string, buys = false) => read({ ...f, "sales_orders.csv": `Order No,Customer,Item Code,Order Qty,Due Date,Status\nSO1,ABC Traders,FAN,100,20/01/2027,${buys ? "Open" : state}`,
    ...(buys ? { "open_po.csv": `PO No,Vendor,Item Code,Order Qty,Delivery Date,Status\nPO1,Kovai Motors,FAN,100,08/01/2027,${state}` } : {}) }, DEC23).dataset[buys ? "receipts" : "demand"]!.map((x) => x.qty);
  for (const state of ["Completed", "COMPLETED", "Order completed", "Complete", "Completed.", "Fully completed", "Dispatch completed", "100% completed", "Completed 18/12/2026"]) assert.deepEqual(left(state), [], state);
  for (const state of ["Production completed", "Work completed", "Packing completed", "Payment completed", "Testing completed", "Partially completed", "Not completed", "To be completed", "Incomplete", "50% completed", "Received"]) assert.deepEqual(left(state), [100], state);
  for (const state of ["Manufacturing completed", "Packing completed", "Payment received", "Payment completed"]) assert.deepEqual(left(state, true), [100], state);
});
// MG 10 and TS 25 add up to 35. A row that says so is no third product, nor is "Overall" with only a number beside it, whatever the number; "Overall" at a place of its own is one.
test("145: a total is one however it is written, and a product called Overall stays", () => {
  const ids = (row: string) => read({ "stock.csv": `Item,Plant,Qty\nMG,Pune Plant,10\nTS,Pune Plant,25\n${row}` }).dataset.products!.map((p) => p.name || p.id);
  for (const name of ["** Total **", "*Total*", "== TOTAL ==", "__Total__", "Total c/f", "Total C/F", "Total b/f", "Total carried forward", "Total brought forward", "Tot.", "Tot", "Grand Tot.", "Sub Tot", "C/F", "Overall", "** Overall **", "*** Page Total ***"]) assert.deepEqual(ids(`${name},,35`), ["MG", "TS"], name);
  for (const row of ["Overall,Pune Plant,35", "Tot,Pune Plant,35", "Summary,Pune Plant,35", "Totem,,35", "Total Station,,35"]) assert.deepEqual(ids(row), ["MG", "TS", row.split(",")[0]], row);
});
// 10 % off 100 is 90. Under "Net Price" the 90 is what is paid; under "Price" the 90 is before the discount: 81.
test("145: a net price has its discount taken off already", () => {
  const price = (heads: string, row: string) => { const r = read({ places: "Place,Type\nWorks,plant", sales_orders: `Order No,Customer,Item,Qty,${heads},Due Date\nSO1,ABC,FAN,100,${row},2027-01-20`, open_po: `PO No,Vendor,Item,Qty,${heads},Due Date\nPO1,KOV,MOTOR,100,${row},2027-01-20`, vendors: `Vendor,Item,Lead Time Days,${heads}\nKOV,BOLT,7,${row}` }).dataset;
    return [r.demand![0].price, r.receipts![0].price, r.purchasing_sources!.find((x) => x.product === "BOLT")!.price]; };
  for (const head of ["Net Price", "Net Rate", "Nett Price", "Net Unit Price", "Discounted Price", "Price after discount"]) assert.deepEqual(price(`${head},Discount %`, "90,10"), [90, 90, 90], head);
  for (const head of ["Price", "Rate", "List Price"]) assert.deepEqual(price(`${head},Discount %`, "90,10"), [81, 81, 81], head);
  assert.deepEqual(price("List Price,Discount %,Net Price", "100,10,90"), [90, 90, 90]);
});
// 100 bodies and 800 bolts for 100 pumps: 1 and 8 each. 60 pumps wanted: 60 and 480.
const PUMP = { places: "Place,Type\nWorks,plant\nABC,customer", products: "Item code,Item name,Unit\nPUMP,Pump 5 HP,Nos\nFAN,Fan,Nos\nBODY,Body,Nos\nBOLT,Bolt,Nos", orders: "Order No,Customer,Item,Qty,Due Date\nSO1,ABC,PUMP,60,2027-02-20", vendors: "Vendor,Item,Price,Lead time days\nKOV,BODY,50,5\nKOV,BOLT,2,5", routes: "From,To,Transit days\nWorks,ABC,2" };
const batchAsked = (r: ReturnType<typeof read>) => r.questions.filter((q) => q.id === "batch").map((q) => q.value);
test("145: a title that counts the product is how many its recipe makes, and nothing is asked", () => {
  const right = [["PUMP", 100, [["BODY", 100], ["BOLT", 800]]]], rows = "PUMP,BODY,100\nPUMP,BOLT,800";
  for (const title of ["BOM for 100 nos pump", "BOM - 100 nos", "BOM 100 nos", "BOM (100 Nos)", "PUMP - 100 Nos", "Pump 5 HP - 100 pcs", "BOM PUMP 100 Nos.", "Batch Size,100,Nos", "Batch Size,,100,Nos", "Batch size:,100,pcs"]) {
    const r = read({ ...PUMP, bom: `${title}\nProduct,Component,Qty\n${rows}` });
    assert.deepEqual([recipe(r.dataset), batchAsked(r), planned(r.dataset, "buy")], [right, [], [["BODY", 60], ["BOLT", 480]]], title);
    const ds = read(PUMP).dataset, up = upload(ds, "production_sources", `${title}\nLocation,Product,Component,Qty\n${rows.replace(/^/gm, "Works,")}`);
    assert.deepEqual([up.missing, up.problems, recipe(ds)], [[], [], right], `upload ${title}`);
  }
  // one sheet, two recipes: each under its own title
  const two = read({ ...PUMP, bom: `PUMP - 100 Nos\nProduct,Component,Qty\n${rows}\nFAN - 50 Nos\nProduct,Component,Qty\nFAN,BODY,50\nFAN,BOLT,200` });
  assert.deepEqual([recipe(two.dataset), batchAsked(two)], [[...right, ["FAN", 50, [["BODY", 50], ["BOLT", 200]]]], []]);
});
test("145: a count that is no batch changes nothing, or is asked", () => {
  const one = [["PUMP", 1, [["BODY", 1], ["BOLT", 8]]]], rows = "Product,Component,Qty\nPUMP,BODY,1\nPUMP,BOLT,8";
  // 1 body goes into a pump: the 100 may be how many are wanted. What the 12 fasteners are nobody knows
  for (const title of ["BOM for 100 nos pump", "PUMP - 100 Nos", "Fasteners - 12 nos"]) { const r = read({ ...PUMP, bom: `${title}\n${rows}` }); assert.deepEqual([recipe(r.dataset), batchAsked(r)], [one, ["1"]], title); }
  // the count is of another product of the file, or a detergent's size
  assert.deepEqual(recipe(read({ ...PUMP, bom: `FAN - 50 Nos\n${rows}\nFAN,BODY,50` }).dataset)[0], one[0]);
  const size = read({ ...PUMP, bom: `Detergent - 500 g\n${rows}` });
  assert.deepEqual([recipe(size.dataset), batchAsked(size)], [one, []]);
});
test("145: what was answered about a recipe is not asked again when the same file comes next week", () => {
  const files = { ...PUMP, bom: "BOM for 100 nos pump\nProduct,Component,Qty\nPUMP,BODY,1\nPUMP,BOLT,8" };
  for (const answer of ["1", "100"]) {
    const first = read(files, MONDAY, undefined, { other: { "batch|PUMP": answer } }).dataset, next = read(files, "2027-01-11", structuredClone(first), { replace: false });
    assert.deepEqual([batchAsked(next), recipe(next.dataset)], [[], [["PUMP", Number(answer), [["BODY", 1], ["BOLT", 8]]]]], answer);
    // another recipe under the same title is another question, and the last answer is proposed
    assert.deepEqual(batchAsked(read({ ...files, bom: files.bom.replace("BOLT,8", "BOLT,9") }, "2027-01-11", structuredClone(first), { replace: false })), [answer], answer);
  }
});

// ---- the second look at the files: 12 to 18 ------------------------------------------------------------------------------
const HEAD = { places: "Place,Type\nWorks,plant\nABC,customer\nKOV,supplier", products: "Item Code,Item Name,Unit\nFAN,Fan,Nos", routes: "From,To,Transit days\nWorks,ABC,2", vendors: "Vendor,Item,Price,Lead time days\nKOV,FAN,50,5" };
// 100 ordered, 60 gone, 40 to go: 40 have to be bought, not 100.
test("an order's quantity is what is still open, whatever stands beside it, through both doors", () => {
  for (const first of ["Ordered Qty", "Order Qty", "Qty Ordered", "Qty"]) for (const open of ["Open Qty", "Pending Qty", "Balance Qty", "Outstanding Qty", "Bal Qty", "Qty Pending"]) for (const back of [false, true]) {
    const heads = back ? `${open},${first}` : `${first},${open}`, row = back ? "40,100" : "100,40", name = `${heads}`;
    const orders = `Order No,Customer,Item Code,${heads},Due Date\nO1,ABC,FAN,${row},2027-01-20`, bought = `PO No,Vendor,Item Code,Location,${heads},Due Date\nP1,KOV,FAN,Works,${row},2027-01-20`;
    const r = read({ ...HEAD, sales_orders: orders }).dataset, up = read(HEAD).dataset, got = upload(up, "demand", orders);
    assert.deepEqual([got.problems, up.demand!.map((d) => [d.qty, d.ordered_qty]), r.demand!.map((d) => [d.qty, d.ordered_qty])], [[], [[40, 100]], [[40, 100]]], name);
    assert.deepEqual([planned(r, "buy"), planned(up, "buy")], [[["FAN", 40]], [["FAN", 40]]], name);
    const po = read(HEAD).dataset; upload(po, "receipts", bought.replace("PO No", "id"));
    assert.deepEqual([read({ ...HEAD, open_po: bought }).dataset.receipts!.map((x) => x.qty), po.receipts!.map((x) => x.qty)], [[40], [40]], name);
  }
});
test("a list with only what was dispatched is read, as orders or as what was sold", () => {
  for (const head of ["Dispatched Qty", "Despatched Qty", "Shipped Qty", "Qty Shipped", "Qty Dispatched", "Shipped Quantity"]) {
    const of = (name: string, text: string) => { const x = read({ ...HEAD, [name]: text }).dataset; return [x.demand, x.history, x.receipts].map((l) => (l ?? []).map((y) => y.qty)); };
    assert.deepEqual(of("list", `Order No,Customer,Item Code,${head},Due Date\nO1,ABC,FAN,30,2027-01-20`), [[30], [], []], head);
    assert.deepEqual(of("open_po", `PO No,Vendor,Item Code,${head},Due Date\nP1,KOV,FAN,30,2027-01-20`), [[], [], [30]], head);
    // without an order's number or the day it is due it is past: nothing more is to go
    for (const day of ["Date", "Dispatch Date"]) assert.deepEqual(of("dispatch register", `${day},Customer,Item Code,${head}\n2026-12-20,ABC,FAN,30`), [[], [30], []], `${day}, ${head}`);
    // beside what was ordered it is what has gone: 100 - 30 = 70
    assert.deepEqual(of("list", `Order No,Customer,Item Code,Ordered Qty,${head},Due Date\nO1,ABC,FAN,100,30,2027-01-20`), [[70], [], []], head);
  }
});
// 2 contactors and 4 breakers in one panel for two motors: 10 panels take 20 and 40, not 10 and 20.
test("a title that only names what a product is for is asked about", () => {
  const f = (name: string, title: string) => ({ places: HEAD.places, routes: HEAD.routes, products: `Item Code,Item Name,Unit\nPNL,${name},Nos\nCONT,Contactor,Nos\nMCB,Breaker,Nos`, vendors: "Vendor,Item,Price,Lead time days\nKOV,CONT,50,5\nKOV,MCB,50,5",
    orders: "Order No,Customer,Item,Qty,Due Date\nSO1,ABC,PNL,10,2027-02-20", bom: `${title}\nProduct,Component,Qty\nPNL,CONT,2\nPNL,MCB,4` });
  const buys = (one: boolean) => (one ? [["CONT", 20], ["MCB", 40]] : [["CONT", 10], ["MCB", 20]]);
  for (const [name, title] of [["Motor Control Panel", "BOM for 2 nos motor"], ["Motor Control Panel", "BOM for 2 motors"], ["Motor Control Panel", "Motor - 2 Nos"], ["Panel for motors", "BOM for 2 nos motors"], ["Pump Starter", "BOM for 2 nos pump"], ["Motor Control Panel", "BOM for 2 motors in one panel"]]) {
    const r = read(f(name, title)), up = read({ ...f(name, title), bom: "Product,Component,Qty\nPNL,CONT,1" }).dataset;
    assert.deepEqual([planned(r.dataset, "buy"), batchAsked(r)], [buys(true), ["1"]], `${title}: ${name}`);
    assert.deepEqual(planned(read(f(name, title), MONDAY, undefined, { other: { "batch|PNL": "2" } }).dataset, "buy"), buys(false), title);
    assert.match(upload(up, "production_sources", `${title}\nLocation,Product,Component,Qty\nWorks,PNL,CONT,2`).problems.join(), /say how many/, title);
  }
  // the title names the product itself: nothing to ask
  for (const [name, title] of [["Motor Control Panel", "BOM for 2 nos motor control panel"], ["Motor Control Panel", "BOM for 2 nos PNL"], ["Motor Control Panel", "BOM for 2 control panels"], ["Motor Control Panel", "PNL - 2 Nos"], ["Centrifugal Pump 5 HP", "BOM for 2 nos pump"], ["Panel for motors", "BOM for 2 panels"], ["Ceiling Fan 48 inch White", "BOM for 2 nos fan"]]) {
    const r = read(f(name, title));
    assert.deepEqual([planned(r.dataset, "buy"), batchAsked(r)], [buys(false), []], `${title}: ${name}`);
  }
});
// 100 less 10 % is 90. That a rate is net of GST says nothing of the discount.
test("a price net of tax still has its discount to come", () => {
  const price = (head: string) => { const d = read({ ...HEAD, sales_orders: `Order No,Customer,Item,Qty,${head},Discount %,Due Date\nSO1,ABC,FAN,100,100,10,2027-01-20`, open_po: `PO No,Vendor,Item,Qty,${head},Discount %,Due Date\nPO1,KOV,FAN,100,100,10,2027-01-20` }).dataset; return [d.demand![0].price, d.receipts![0].price]; };
  for (const head of ["Rate (net of GST)", "Rate net of taxes", "Price net of VAT", "Price after GST", "Rate (net of GST) before discount"]) assert.deepEqual(price(head), [90, 90], head);
  for (const head of ["Net Rate", "Net Rate (net of GST)", "Price after discount", "Rate (net of GST and discount)", "Rate net of discount", "Rate Net"]) assert.deepEqual(price(head), [100, 100], head);
});
test("72: Tot. or Overall with only a quantity is a total whatever it adds up to, unless a product is called so", () => {
  const ids = (files: Record<string, string>) => read(files).dataset.location_products!.map((l) => [l.product, l.on_hand]);
  for (const name of ["Tot.", "Tot", "Overall", "Overall:", "C/F", "Grand Tot.", "** Overall **"]) for (const q of [35, 60]) {
    assert.deepEqual(ids({ "stock.csv": `Item,Plant,Qty\nMG,Pune,10\nTS,Pune,25\n${name},,${q}` }), [["MG", 10], ["TS", 25]], `${name} ${q}`);
    assert.deepEqual(ids({ "stock.csv": `Item,Qty\nMG,10\nTS,25\n${name},${q}` }), [["MG", 10], ["TS", 25]], `${name} ${q}`);
  }
  // an overall is also something to wear: the list of products says so
  assert.deepEqual(ids({ "items.csv": "Item Code,Item Name\nOVR,Overall", "stock.csv": "Item,Qty\nMG,10\nTS,25\nOverall,60" }), [["MG", 10], ["TS", 25], ["OVR", 60]]);
});
// 50 motors and 150 blades for 50 fans, 20 and 60 for 20: 1 and 3 in each. 10 of either take 10 and 30.
test("74: a title over rows that only have codes is about them, and a batch size needs no Nos", () => {
  const two = (a: string, b: string) => ({ places: HEAD.places, routes: HEAD.routes, vendors: "Vendor,Item,Price,Lead time days\nKOV,M1,50,5\nKOV,B1,5,5\nKOV,M2,50,5\nKOV,B2,5,5", orders: "Order No,Customer,Item,Qty,Due Date\nSO1,ABC,CF-48,10,2027-02-20\nSO2,ABC,EX-12,10,2027-02-20",
    bom: `${a}\nProduct,Component,Qty\nCF-48,M1,50\nCF-48,B1,150\n${b}\nProduct,Component,Qty\nEX-12,M2,20\nEX-12,B2,60` }), right = [["B1", 30], ["B2", 30], ["M1", 10], ["M2", 10]];
  // whether CF-48 is the ceiling fan no file says: asked, and read as the title has it, for every part goes in by the fifty
  for (const [a, b] of [["Ceiling Fan - 50 Nos", "Exhaust Fan - 20 Nos"], ["Ceiling Fan 50 pcs", "Exhaust Fan 20 pcs"]]) { const r = read(two(a, b)); assert.deepEqual([planned(r.dataset, "buy"), batchAsked(r), r.files.find((x) => x.name === "bom")!.skipped], [right, ["50", "20"], []], a); }
  for (const say of [(n: number) => `Batch Size: ${n}`, (n: number) => `Batch size,${n}`, (n: number) => `BOM (batch size ${n})`, (n: number) => `Lot size = ${n}`, (n: number) => `Batch qty ${n} - rev 3`]) {
    const r = read(two(say(50), say(20)));
    assert.deepEqual([planned(r.dataset, "buy"), batchAsked(r)], [right, []], say(50));
    const up = read({ ...two("", ""), bom: "Product,Component,Qty\nCF-48,M1,1\nCF-48,B1,1\nEX-12,M2,1\nEX-12,B2,1" }).dataset, got = upload(up, "production_sources", two(say(50), say(20)).bom.replace(/^(CF|EX)/gm, "Works,$1").replace(/^Product/gm, "Location,Product"));
    assert.deepEqual([got.problems, planned(up, "buy")], [[], right], say(50));
  }
  // one motor can't make 50 fans: asked. Neither can 30 kg of an item whose unit no file gives
  const one = read({ ...two("Batch Size: 50", "Batch Size: 20"), bom: "Batch Size: 50\nProduct,Component,Qty\nCF-48,M1,1\nCF-48,B1,3" });
  assert.equal(batchAsked(one).length, 1);
  const mix = (unit: string) => read({ places: HEAD.places, products: `Item Code,Item Name,Unit\nR1,Flour,kg\nR2,Salt,kg${unit}`, bom: "Batch Size: 50\nProduct,Component,Qty\nMIX,R1,30\nMIX,R2,21" });
  assert.deepEqual([batchAsked(mix("")).length, batchAsked(mix("\nMIX,Mix,kg")), recipe(mix("\nMIX,Mix,kg").dataset)], [1, [], [["MIX", 50, [["R1", 30], ["R2", 21]]]]]);
  // a line about some of the parts is no title of another recipe
  assert.deepEqual(recipe(read({ ...PUMP, bom: "PUMP - 100 Nos\nProduct,Component,Qty\nPUMP,BODY,100\nFasteners - 12 nos\nPUMP,BOLT,800" }).dataset), [["PUMP", 100, [["BODY", 100], ["BOLT", 800]]]]);
  // nor is a part with its quantity below its product
  assert.deepEqual(recipe(read({ ...PUMP, bom: "PUMP - 100 Nos\nProduct,Component,Qty\nPUMP,BODY,100\nPUMP,BOLT,800 Nos\nFAN,BODY,1" }).dataset)[0], ["PUMP", 100, [["BODY", 100], ["BOLT", 800]]]);
});
test("the last answer about a recipe is proposed when one part of it changed", () => {
  const kinds: [string, string, string, string][] = [
    ["BOM for 100 nos pump\nProduct,Component,Qty\nPUMP,BODY,1\nPUMP,BOLT,8", "8", "9", "1"],              // a title that may be about it
    ["Batch Size: 100\nProduct,Component,Qty\nPUMP,BODY,1\nPUMP,BOLT,8", "8", "9", "100"],               // fewer parts than the title's count
    ["Product,Component,Qty per batch\nPUMP,BODY,20\nPUMP,BOLT,160", "160", "180", ""]];                    // a batch of nobody knows how many
  for (const [bom, was, now, blank] of kinds) for (const answer of ["20", "50"]) {
    const files = { ...PUMP, bom }, changed = { ...PUMP, bom: bom.replace(new RegExp(`${was}$`), now) };
    assert.deepEqual(batchAsked(read(changed)), [blank], bom);
    const first = read(files, MONDAY, undefined, { other: { "batch|PUMP": answer } }).dataset, next = read(changed, "2027-01-11", structuredClone(first), { replace: false });
    assert.deepEqual([batchAsked(next), next.dataset.production_sources![0].output_qty], [[answer], Number(answer)], bom);
    // all of it written for another number: what was said of the old one says nothing
    const other = { ...PUMP, bom: bom.replace(/,(\d+)(?=\n|$)/g, (_, n: string) => `,${Number(n) * 100}`) };
    assert.notDeepEqual(batchAsked(read(other, "2027-01-11", structuredClone(first), { replace: false })), [answer], bom);
  }
});

// ---- #119, 1 -------------------------------------------------------------------------------------------------------------
// Three rows are three materials, however they are headed. 400 + 300 + 50 are there. In the other list of a recipe "PUMP - 100 Nos" alone in its row still is the title of what follows.
test("a stock list of raw materials keeps every row", () => {
  const there = (text: string) => (read({ "stock.csv": text }).dataset.location_products ?? []).map((l) => l.on_hand);
  assert.deepEqual(there("Raw Material,Stock,Unit\nBolt M8,400,Nos\nBolt M10,300,Nos\nNut,50,Nos\n"), [400, 300, 50]);
  assert.deepEqual(there("Component Name,Stock,UOM\nSheet,400,Kg\nRod,300,Kg\n"), [400, 300]);
  assert.deepEqual(there("Part,Stock,Unit\nBolt M8,400,Nos\nBolt M10,300,Nos\n"), [400, 300]);
});

// ---- #130 ----------------------------------------------------------------------------------------------------------------
// A stock list of two columns under a title: the second row is its headings, the two rows below it are 120 and 45 there.
test("a stock list of two columns under a title is read", () => {
  for (const headings of ["Name of Item,Closing Stock", "Name of Item,Physical Stock", "Name of Item,Qty on hand"]) {
    const r = read({ "report.csv": `Stock Summary as on 31-Dec-2026,\n${headings}\nBolt M8,120\nNut M8,45\n` });
    assert.deepEqual((r.dataset.location_products ?? []).map((l) => [r.dataset.products!.find((p) => p.id === l.product)!.name, l.on_hand]), [["Bolt M8", 120], ["Nut M8", 45]], headings);
  }
});
