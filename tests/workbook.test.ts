// Bringing in a planner's own files. The files in fixtures/planner-files are laid out the way small companies export
// them: "Rs 2,450", 15/12/2026, a duplicate row, negative stock, no place on the purchase orders, one sales row a month.
// Every expected value below was read off the files by eye.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changesOf, dayFirstIn, detectKind, readNumber, readWorkbook, type Answers } from "../scp/web/src/lib/workbook";
import { parseDelimited } from "../scp/web/src/lib/tabular";
import { broughtForward } from "../scp/web/src/lib/sampleDates";
import { validateDataset } from "../server/engine/validate.ts";
import { releaseForecast } from "../server/engine/forecast.ts";
import { runPlan } from "../server/engine/core.ts";
import { runPromise } from "../server/engine/planning.ts";
import type { Dataset } from "../scp/web/src/api/types";

const NAMES = ["stock", "products", "suppliers", "open_orders", "sales_history"];
const file = (n: string) => ({ name: n, grid: parseDelimited(readFileSync(new URL(`./fixtures/planner-files/${n}.csv`, import.meta.url), "utf8")) });
const csv = (name: string, text: string) => ({ name, grid: parseDelimited(text) });
const blank = (start = "2026-12-22") => ({ schema_version: "1", settings: { company_name: "T", currency: "INR", planning_start: start, horizon_days: 84, bucket: "week", week_start: 0 }, calendars: [], locations: [], products: [], location_products: [], purchasing_sources: [], production_sources: [], lanes: [], demand: [], receipts: [], history: [], resources: [] }) as unknown as Dataset;
const TODAY = "2026-12-22";
const all = (answers: Answers = {}) => readWorkbook(NAMES.map(file), blank(), { replace: true, ...answers }, TODAY);
const by = (r: ReturnType<typeof all>, n: string) => r.files.find((f) => f.name === n)!;

test("each file is recognised by its headings", () => {
  assert.deepEqual(all().files.map((f) => f.kind), ["stock", "products", "suppliers", "purchases", "sales"]);
  assert.equal(detectKind("MB52_Stock_OnHand", ["Plant_Code", "Item_No", "SOH_Qty"]), "stock");
  assert.equal(detectKind("Transport_Routes", ["From_Site", "To_Site", "Transit_Days"]), "routes");
  assert.equal(detectKind("Sheet1", ["Sales Order", "Customer", "SKU", "Requested Date", "Qty"]), "orders");
  assert.equal(detectKind("Sheet2", ["Parent", "Component", "Qty per"]), "parts");
  assert.equal(detectKind("Notes", ["Remember", "To call"]), "skip");
});

test("every row is used or listed with its line and reason", () => {
  const r = all();
  for (const f of r.files) assert.equal(f.used + f.skipped.length, f.rows, f.name);
  assert.deepEqual(by(r, "products").skipped, [{ line: 10, why: "the same row appears twice; used once" }]);
  assert.deepEqual(by(r, "stock").changed, [{ line: 3, what: "MG-500 at Pune Plant shows -25: planned as 0 until it is counted" }]);
  assert.equal(by(r, "sales_history").used, 144);
  const bad = readWorkbook([csv("stock", "Item,Place,Qty\nA,Pune DC,ten\nB,Pune DC,\nC,Pune DC,5")], blank(), { replace: true, columns: { stock: { location: 1 } } }, TODAY);
  assert.deepEqual(bad.files[0].skipped.map((s) => s.line), [2, 3]);
  assert.match(bad.files[0].skipped[0].why, /“ten” is not a number/);
  assert.deepEqual(bad.dataset.location_products!.map((x) => [x.product, x.on_hand]), [["C", 5]]);
});

test("prices, dates and quantities are read as they were meant", () => {
  const ds = all().dataset;
  assert.deepEqual(ds.products!.map((p) => p.price), [2450, 1890, 1650, 640, 910, 720, 780, 1120]);
  assert.deepEqual(ds.receipts!.map((x) => [x.erp_ref, x.product, x.qty, x.due_date]), [["PO-2231", "MG-750", 500, "2027-01-08"], ["PO-2232", "KT-15", 1000, "2026-12-15"], ["PO-2233", "IC-2000", 300, "2027-02-03"]]);
  assert.equal(ds.location_products!.find((x) => x.product === "IC-2000" && x.location === "PUNE-PLANT")!.on_hand, 1240);
  // one row a month, dated the 1st, is the month's total: July has 31 days
  assert.deepEqual(ds.history![0], { location: "MUMBAI-DC", product: "MG-750", date: "2025-07-01", qty: 397, period_days: 31 });
  assert.equal(all({ salesAre: "asDated" }).dataset.history![0].period_days, undefined);
  const cells: [string, number | null][] = [["Rs 2,450", 2450], ["₹1,00,000.50", 100000.5], ["(25)", -25], ["25-", -25], ["1.234,56", 1234.56], ["12,5", 12.5], ["1,240", 1240], ["-$5", -5], ["n/a", null], ["12 boxes", null], ["", null]];
  for (const [text, value] of cells) assert.equal(readNumber(text), value, text);
});

test("the way round of dates comes from the dates, and is asked when they don't say", () => {
  assert.equal(dayFirstIn(["03/02/2027", "15/12/2026"]), true);
  assert.equal(dayFirstIn(["03/02/2027", "12/15/2026"]), false);
  assert.equal(dayFirstIn(["03/02/2027"]), null);
  const one = [csv("open_po", "PO,Item,Qty,Due date,Plant\nP1,A,5,03/02/2027,Pune")];
  const r = readWorkbook(one, blank(), { replace: true }, TODAY);
  assert.equal(r.questions.find((q) => q.id === "dates")!.value, "day");
  assert.equal(r.dataset.receipts![0].due_date, "2027-02-03");
  assert.equal(readWorkbook(one, blank(), { replace: true, dayFirst: false }, TODAY).dataset.receipts![0].due_date, "2027-03-02");
});

test("nothing is made up: what is missing is said, asked for, and left empty", () => {
  const r = all();
  assert.equal(r.dataset.purchasing_sources!.length, 3);       // the three products on open purchase orders
  assert.ok(r.gaps.some((g) => g.startsWith("5 products have no supplier")));
  assert.deepEqual(r.questions.filter((q) => q.id === "supplier").map((q) => [q.subject, q.value]), ["MG-500", "TS-2", "HB-300", "SW-700", "RC-18"].map((p) => [p, ""]));
  assert.ok(r.dataset.products!.every((p) => p.standard_cost === undefined));
  assert.equal(r.dataset.history!.length, 144);
  assert.match(r.questions.find((q) => q.id === "transit")!.why!, /guess/);
  const told = all({ suppliers: { "MG-500": "S1" }, transit: { "PUNE-PLANT>MUMBAI-DC": 4 } });
  assert.deepEqual(told.dataset.purchasing_sources!.filter((s) => s.product === "MG-500").map((s) => [s.supplier, s.location, s.lead_time_days, s.moq]), [["S1", "PUNE-PLANT", 21, 500]]);
  assert.equal(told.dataset.lanes![0].modes[0].transit_days, 4);
});

test("an unreadable or missing lead time is asked for, never assumed", () => {
  const files = [csv("stock", "Item,Warehouse,Stock\nA,Main DC,5"), csv("suppliers", "Supplier,Supplier Name,Lead Time\nS1,Acme,soon"), csv("sales", "Date,Item,Warehouse,Qty\n2026-12-01,A,Main DC,3")];
  const r = readWorkbook(files, blank(), { replace: true }, TODAY);
  assert.equal(r.dataset.purchasing_sources!.length, 0);
  assert.deepEqual(r.questions.filter((q) => q.id === "leadTime").map((q) => [q.subject, q.value]), [["S1", ""]]);
  assert.equal(readWorkbook(files, blank(), { replace: true, leadTimes: { S1: 9 } }, TODAY).dataset.purchasing_sources![0].lead_time_days, 9);
});

test("the files give a company the engine accepts, and a plan that buys", () => {
  const ds = all({ suppliers: { "MG-500": "S1", "TS-2": "S2", "HB-300": "S1", "SW-700": "S2", "RC-18": "S2" } }).dataset;
  assert.deepEqual(validateDataset(ds as never).issues.filter((i) => i.severity === "error"), []);
  const planned = releaseForecast(ds as never).dataset as Dataset;
  // July 2025: 546 of MG-500 in 31 days is 123 a week; the last whole month, November 2026, 712 in 30 days is 166
  const week = planned.demand!.filter((d) => d.product === "MG-500").map((d) => d.qty)[0];
  assert.ok(week > 123 && week < 190, `weekly forecast ${week}`);
  const plan = runPlan(planned as never);
  assert.equal(new Set(plan.orders.filter((o) => o.kind === "buy").map((o) => o.product)).size > 0, true);
});

test("the same files again change nothing; fresh ones update instead of doubling", () => {
  const first = all().dataset;
  assert.deepEqual(changesOf(first, readWorkbook(NAMES.map(file), first, {}, TODAY).dataset), []);
  const week2 = [csv("stock", "Item Code,Location,Stock Qty\nMG-750,Pune Plant,150"), csv("open_orders", "PO Number,Supplier Code,Item Code,Order Qty,Delivery Date\nPO-2231,S1,MG-750,450,18/01/2027\nPO-2240,S2,TS-2,200,20/01/2027")];
  const r = readWorkbook(week2, first, {}, "2026-12-29");
  assert.deepEqual(r.dataset.receipts!.map((x) => [x.erp_ref, x.qty, x.due_date]), [["PO-2231", 450, "2027-01-18"], ["PO-2232", 1000, "2026-12-15"], ["PO-2233", 300, "2027-02-03"], ["PO-2240", 200, "2027-01-20"]]);
  assert.equal(r.dataset.settings.planning_start, "2026-12-29");
  const gone = r.questions.filter((q) => q.id === "absent");
  assert.deepEqual(gone.map((q) => [q.subject, q.value]), [["purchases", "keep"], ["stock", "keep"]]);
  const cleared = readWorkbook(week2, first, { absent: { purchases: "clear" } }, "2026-12-29").dataset;
  assert.deepEqual(cleared.receipts!.map((x) => x.erp_ref), ["PO-2231", "PO-2240"]);
});

test("month columns, customer orders, parts and machines are read from one workbook", () => {
  const r = readWorkbook([
    csv("Sales by month", "SKU,Depot,Jan-26,Feb-26\nFG1,North DC,310,280"),
    csv("Sales orders", "Order No,Customer,SKU,Requested Date,Qty\nSO1,Zenith Stores,FG1,2027-01-10,12"),
    csv("BOM", "Parent,Component,Qty per,Scrap %,Plant\nFG1,RM1,2.5,4,Works 1"),
    csv("Machines", "Machine,Plant,Hours per day\nPress,Works 1,16"),
  ], blank(), { replace: true }, TODAY);
  assert.deepEqual(r.dataset.history!.map((h) => [h.date, h.qty, h.period_days]), [["2026-01-01", 310, 31], ["2026-02-01", 280, 28]]);
  assert.deepEqual(r.dataset.demand!.map((d) => [d.order, d.kind, d.location, d.date, d.qty]), [["SO1", "sales_order", "ZENITH-STORES", "2027-01-10", 12]]);
  assert.equal(r.dataset.locations!.find((l) => l.id === "ZENITH-STORES")!.type, "customer");
  assert.deepEqual(r.dataset.production_sources![0].components!.map((c) => [c.product, c.qty, c.scrap]), [["RM1", 2.5, 0.04]]);
  assert.equal(r.dataset.resources![0].hours_per_shift, 16);
});

test("the sample files stay about now: their dates move on by whole months", () => {
  assert.deepEqual(broughtForward([["31/12/2026", "15/12/2026", "MG-750"]], "2027-02-03"), [["28/02/2027", "15/02/2027", "MG-750"]]);
  assert.deepEqual(broughtForward([["15/12/2026"]], TODAY), [["15/12/2026"]]);
});

test("a customer is offered the stock in the warehouse without a routes file", () => {
  // 100 at the depot, 40 ordered: all 40 are there. The files name no route, so the days are asked for.
  const r = readWorkbook([
    csv("Stock", "SKU,Location,On hand\nFG1,Pune Plant,0\nFG1,North Depot,100\nFG2,Pune Plant,30\nFG2,North Depot,0"),
    csv("Suppliers", "Supplier,SKU,Lead time days,Price\nAcme,FG1,7,10\nAcme,FG2,7,10"),
    csv("Sales orders", "Order No,Customer,SKU,Requested Date,Qty\nSO1,Zenith Stores,FG1,2027-01-10,40\nSO2,Zenith Stores,FG2,2027-01-10,30"),
  ], blank(), { replace: true, receiveAt: "PUNE-PLANT" }, TODAY), ds = r.dataset;
  const at = (id: string) => ds.locations!.find((l) => l.id === id)?.type;
  assert.deepEqual([at("NORTH-DEPOT"), at("ZENITH-STORES")], ["dc", "customer"]);
  const kept = runPromise(ds as never, "entry").orders.map((o) => [o.product, o.confirmed, o.on_time, o.lines.map((l) => l.ship_from)]);
  assert.deepEqual(kept[0], ["FG1", 40, 40, ["NORTH-DEPOT"]]);
  assert.deepEqual(kept[1].slice(0, 3), ["FG2", 30, 30]);
  assert.equal(runPlan(ds as never).kpis.on_time_fill_rate, 1);
  assert.ok(r.questions.some((q) => q.id === "transit" && q.subject === "NORTH-DEPOT>ZENITH-STORES"));
  // next week a third product lies in the depot and is ordered too: the same route takes it
  const next = readWorkbook([csv("Stock", "SKU,Location,On hand\nFG3,North Depot,60"), csv("Sales orders", "Order No,Customer,SKU,Requested Date,Qty\nSO3,Zenith Stores,FG3,2027-01-10,60")], ds, {}, TODAY).dataset;
  assert.equal(runPromise(next as never, "entry").orders.find((o) => o.product === "FG3")!.on_time, 60);
});
