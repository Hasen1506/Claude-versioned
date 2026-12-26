// Batches, holds, counts and the weekly roll, worked by hand. A dairy: plant P makes cheese (keeps 30 days, worth 20) from
// 5 litres of milk each (keeps 10 days, worth 2). Depot D is a day away. Kumar (K) buys from the plant or the depot.
// The plan starts on Monday 5 January 2026.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCycleCounts } from "../../server/engine/analytics.ts";
import { buildAccountingView } from "../../server/engine/commercial.ts";
import { runPlan, validateDataset } from "../../server/engine/core.ts";
import { salesAction } from "../../server/engine/selling.ts";
import { postActual, rollForward } from "../../server/engine/execution.ts";
import { batchBook, runActuals } from "../../server/engine/journal.ts";
import { freeNumber } from "../../server/engine/firm.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { readDataset } from "../../server/engine/validate.ts";
import type { Dataset } from "../../server/types.ts";

const START = "2026-01-05";
type Req = Omit<Parameters<typeof postActual>[1], "action">;
const near = (a: number | null | undefined, b: number, eps = 0.005) => assert.ok(a != null && Math.abs(a - b) <= eps, `${a} is not ${b}`);
const row = (location: string, product: string, on_hand: number, o = {}) => ({ location, product, on_hand, ...o });

function dairy(o: Record<string, unknown> = {}): Dataset {
  return {
    settings: { planning_start: START, horizon_days: 28, bucket: "week", currency: "INR", default_lot_policy: "L4L" },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "D", name: "Depot", type: "dc" }, { id: "S", name: "Farm", type: "supplier" }, { id: "K", name: "Kumar", type: "customer" }],
    products: [{ id: "MILK", name: "Milk", type: "RM", standard_cost: 2, shelf_life_days: 10 }, { id: "CHEESE", name: "Cheese", type: "FG", standard_cost: 20, price: 40, shelf_life_days: 30 }, { id: "BOX", name: "Box", type: "RM", standard_cost: 1 }],
    location_products: [row("P", "MILK", 0), row("P", "CHEESE", 0), row("D", "CHEESE", 0), row("P", "BOX", 0)],
    purchasing_sources: [{ id: "PM", supplier: "S", product: "MILK", location: "P", price: 2, lead_time_days: 1 }],
    production_sources: [{ id: "MK", location: "P", product: "CHEESE", output_qty: 1, components: [{ product: "MILK", qty: 5 }], operations: [], fixed_lead_time_days: 1 }],
    lanes: [{ id: "PD", origin: "P", destination: "D", modes: [{ mode: "road", transit_days: 1 }] }, { id: "DK", origin: "D", destination: "K", modes: [{ mode: "road", transit_days: 1 }] }],
    demand: [], receipts: [], batches: [], movements: [], ...o,
  } as unknown as Dataset;
}
/** 60 cheese at the plant: 10 without a batch, 20 of B2 good until the 12th, 30 of B1 good until the 20th. */
const cellar = (o: Record<string, unknown> = {}): Dataset => {
  const lots = [[null, 10, null], ["B1", 30, "2026-01-20"], ["B2", 20, "2026-01-12"]] as const;
  return dairy({ location_products: [row("P", "MILK", 0), row("P", "CHEESE", 60), row("D", "CHEESE", 0), row("P", "BOX", 0)], batches: lots.filter((l) => l[0]).map(([id, , expires_on]) => ({ id, product: "CHEESE", made_on: "2025-12-20", expires_on })),
    movements: lots.map(([batch, qty], i) => ({ id: `GM-0000${i + 1}`, date: "2026-01-02", type: "opening", location: "P", product: "CHEESE", qty, batch })), ...o });
};
const sold = (id: string, qty: number, date = "2026-01-07", o = {}) => ({ id, kind: "sales_order", location: "K", product: "CHEESE", qty, date, ...o });
const must = (ds: Dataset, action: string, r: Req = {}): Dataset => { const x = postActual(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset!; };
const refused = (ds: Dataset, action: string, r: Req, why: RegExp) => { const x = postActual(ds, { action, date: START, ...r } as never); assert.equal(x.report.ok, false, `accepted: ${x.report.message}`); assert.equal(x.dataset, null); assert.match(x.report.message, why); };
const stock = (ds: Dataset, location = "P", product = "CHEESE") => runActuals(ds).stock.find((r) => r.location === location && r.product === product)!;
const lots = (ds: Dataset, location = "P", product = "CHEESE") => stock(ds, location, product).lots.map((l) => [l.batch, l.stock_type, l.qty]);
const last = (ds: Dataset, n: number) => ds.movements!.slice(-n).map((m) => [m.type, m.batch ?? null, m.qty]);
const buys = (ds: Dataset, product: string) => runPlan(ds).orders.filter((o) => o.kind === "buy" && o.product === product).reduce((t, o) => t + o.qty, 0);
const makes = (ds: Dataset) => runPlan(ds).orders.filter((o) => o.kind === "make").reduce((t, o) => t + o.qty, 0);

test("STOCK-01 a receipt gets a batch of its day, and it keeps as long as the product does", () => {
  // Received on the 5th, milk keeps 10 days: good until the 15th. The second receipt of the day is number 2.
  let ds = dairy({ receipts: [{ id: "R1", kind: "purchase", location: "P", product: "MILK", qty: 100, due_date: START, source: "PM" }] });
  ds = must(ds, "receive", { order: "R1", qty: 60 });
  ds = must(ds, "receive", { order: "R1", qty: 30 });
  ds = must(ds, "receive", { order: "R1", qty: 10, batch: "FARM-7", expires_on: "2026-01-09", supplier_batch: "F7" });
  assert.deepEqual(ds.batches!.map((b) => [b.id, b.expires_on, b.supplier_batch ?? ""]), [["260105-1", "2026-01-15", ""], ["260105-2", "2026-01-15", ""], ["FARM-7", "2026-01-09", "F7"]]);
  assert.deepEqual(lots(ds, "P", "MILK"), [["FARM-7", "unrestricted", 10], ["260105-1", "unrestricted", 60], ["260105-2", "unrestricted", 30]]);
});

test("STOCK-02 goods leave first to expire first, and what has no batch before them", () => {
  // 45 sold: the 10 without a batch, all 20 of B2 (the 12th), 15 of B1 (the 20th). 15 of B1 stay.
  const ds = must(cellar({ demand: [sold("SO1", 45)] }), "deliver", { order: "SO1", ship_from: "P" });
  assert.deepEqual(last(ds, 3), [["sale", null, 10], ["sale", "B2", 20], ["sale", "B1", 15]]);
  assert.deepEqual(lots(ds), [["B1", "unrestricted", 15]]);
});

test("STOCK-03 what is past its date is not sold, promised or planned", () => {
  // 50 wanted on the 7th: 60 are there, nothing to make. Wanted on the 15th: B2 (20) ended on the 12th, 40 are left and 10 have
  // to be made, whether the plan looks from the 5th or from the 13th. On the 13th 40 can be promised from stock.
  const at = (start: string, wanted = "2026-01-15") => { const ds = cellar({ demand: [sold("SO1", 50, wanted, { location: "P" })] }); ds.settings.planning_start = start; return ds; };
  near(makes(at(START, "2026-01-07")), 0);
  near(makes(at(START)), 10);
  near(makes(at("2026-01-13")), 10);
  refused(at("2026-01-13"), "deliver", { order: "SO1", ship_from: "P", qty: 50, date: "2026-01-13" }, /expir/i);
  assert.deepEqual([stock(at("2026-01-13")).unrestricted, stock(at("2026-01-13")).expired], [40, 20]);
  const now = at("2026-01-13", "2026-01-13"); now.production_sources = [];
  assert.deepEqual([runPromise(now).orders[0].confirmed, runPromise(now).orders[0].unconfirmed], [40, 10]);
});

test("STOCK-04 a transfer arrives in the batches it left with, and the rest is still on the way", () => {
  // 35 leave: 10 without a batch, 20 of B2, 5 of B1. 32 arrive, so 3 of B1 are on the way. B2 keeps its date at the depot.
  let ds = must(cellar({ receipts: [{ id: "T1", kind: "transfer", location: "D", product: "CHEESE", qty: 35, due_date: "2026-01-06", source: "PD" }] }), "ship", { order: "T1" });
  assert.equal(stock(ds, "D").in_transit, 35);
  ds = must(ds, "receive", { order: "T1", qty: 32, date: "2026-01-06" });
  assert.deepEqual(lots(ds, "D").sort(), [["B1", "unrestricted", 2], ["B2", "unrestricted", 20], [null, "unrestricted", 10]].sort());
  assert.equal(stock(ds, "D").lots.find((l) => l.batch === "B2")!.expires_on, "2026-01-12");
  assert.deepEqual([stock(ds).master_on_hand, stock(ds, "D").master_on_hand, stock(ds, "D").in_transit], [25, 32, 3]);
});

test("STOCK-05 a blocked batch stays in stock but nobody can use it, until it is unblocked", () => {
  // 30 of B1 blocked: still 60 there, 30 to use. 40 wanted: 10 have to be made. Unblocked: none.
  const blocked = must(cellar({ demand: [sold("SO1", 40, "2026-01-07", { location: "P" })] }), "move", { location: "P", product: "CHEESE", qty: 30, batch: "B1", stock_type: "unrestricted", to_type: "blocked" });
  assert.deepEqual([stock(blocked).master_on_hand, stock(blocked).unrestricted, stock(blocked).blocked], [60, 30, 30]);
  assert.deepEqual(last(blocked, 2), [["status", "B1", -30], ["status", "B1", 30]]);
  near(makes(blocked), 10);
  refused(blocked, "deliver", { order: "SO1", ship_from: "P" }, /30/);
  const free = must(blocked, "move", { location: "P", product: "CHEESE", qty: 30, batch: "B1", stock_type: "blocked", to_type: "unrestricted" });
  near(makes(free), 0);
  assert.equal(stock(free).blocked, 0);
  refused(free, "move", { location: "P", product: "CHEESE", qty: 31, batch: "B1", stock_type: "unrestricted", to_type: "blocked" }, /30/);
});

test("STOCK-06 scrapping what has expired takes those batches and nothing else", () => {
  const ds = must(cellar(), "scrap_expired", { date: "2026-01-13" });
  assert.deepEqual(last(ds, 1), [["scrap", "B2", 20]]);
  assert.equal(stock(ds).master_on_hand, 40);
  refused(ds, "scrap_expired", { date: "2026-01-13" }, /Nothing in stock is past/);
});

test("STOCK-07 a count sheet holds postings, then posts the difference per batch", () => {
  // Books: 10, B2 20, B1 30. Counted 10, 18 and 31: 2 of B2 missing, 1 of B1 too many. 60 becomes 59.
  let ds = must(cellar({ demand: [sold("SO1", 5)] }), "count_doc", { nodes: [{ location: "P", product: "CHEESE" }], block: true });
  const sheet = ds.inventory_docs![0];
  assert.deepEqual(sheet.items!.map((i) => i.book_qty).sort((a, b) => a - b), [10, 20, 30]);
  refused(ds, "deliver", { order: "SO1", ship_from: "P" }, /PI-00001/);
  refused(ds, "count_post", { doc: sheet.id }, /not counted yet/);
  ds = must(ds, "count_enter", { doc: sheet.id, counts: [[null, 10], ["B2", 18], ["B1", 31]].map(([batch, qty]) => ({ location: "P", product: "CHEESE", batch, qty })) as never });
  ds = must(ds, "count_post", { doc: sheet.id });
  assert.deepEqual(last(ds, 2), [["adjustment", "B2", -2], ["adjustment", "B1", 1]]);
  assert.equal(stock(ds).master_on_hand, 59);
  must(ds, "deliver", { order: "SO1", ship_from: "P" });
});

test("STOCK-08 goods that leave between the count and its posting are not taken off twice", () => {
  // Frozen when opened at 60, 10 leave, 60 counted that morning: no difference, 50 stay.
  const open = (book_basis: "frozen" | "at_count") => must(must(cellar({ demand: [sold("SO1", 10)] }), "count_doc", { nodes: [{ location: "P", product: "CHEESE" }], block: false, book_basis }), "deliver", { order: "SO1", ship_from: "P" });
  const all = (ds: Dataset) => ds.inventory_docs![0].items!.map((i) => ({ location: "P", product: "CHEESE", batch: i.batch ?? null, qty: i.book_qty }));
  let ds = open("frozen");
  ds = must(must(ds, "count_enter", { doc: "PI-00001", counts: all(ds) as never }), "count_post", { doc: "PI-00001" });
  assert.equal(stock(ds).master_on_hand, 50);
  // Taken when counted: the books say 50 by then (20 and 30). 48 found, 2 of B1 missing: 48 stay.
  ds = open("at_count");
  refused(ds, "count_enter", { doc: "PI-00001", counts: all(ds) as never }, /Record the book stock/);
  ds = must(ds, "count_book", { doc: "PI-00001" });
  ds = must(must(ds, "count_enter", { doc: "PI-00001", counts: all(ds).map((c) => (c.batch === "B1" ? { ...c, qty: 28 } : c)) as never }), "count_post", { doc: "PI-00001" });
  assert.equal(stock(ds).master_on_hand, 48);
});

test("STOCK-09 cycle counts: classes by value used, due dates by class, accuracy from real counts", () => {
  // Used in December: 40 cheese × 20 = 800, 75 milk × 2 = 150, 50 boxes × 1 = 50. Together 1,000: cheese is the first 80 % (A),
  // milk takes it to 95 % (B), boxes are the rest (C). A is counted 12 times a year, every 31 days; B 4 times, every 92; C once.
  const out = (id: string, product: string, qty: number) => ({ id, date: "2025-12-15", type: "issue", location: "P", product, qty });
  let ds = dairy({ location_products: [row("P", "MILK", 50), row("P", "CHEESE", 100), row("P", "BOX", 10)], movements: [out("GM-00001", "CHEESE", 40), out("GM-00002", "MILK", 75), out("GM-00003", "BOX", 50)] });
  let plan = runCycleCounts(ds);
  assert.deepEqual(plan.rows.map((r) => [r.product, r.cls, r.used_value, r.share, r.due]), [["CHEESE", "A", 800, 0.8, true], ["MILK", "B", 150, 0.15, true], ["BOX", "C", 50, 0.05, true]]);
  assert.deepEqual(plan.classes.map((c) => c.accuracy), [null, null, null]);
  // Cheese counted on 1 January: 97 found of 100. Milk as booked. Cheese is due again on 1 February, milk on 3 April.
  ds = must(ds, "count", { date: "2026-01-01", counts: [{ location: "P", product: "CHEESE", qty: 97 }, { location: "P", product: "MILK", qty: 50 }] as never });
  plan = runCycleCounts(ds);
  assert.deepEqual(plan.rows.map((r) => [r.last_counted, r.next_due, r.due]), [["2026-01-01", "2026-02-01", false], ["2026-01-01", "2026-04-03", false], [null, START, true]]);
  assert.deepEqual(plan.classes.map((c) => [c.cls, c.counted, c.accuracy, c.difference_value]), [["A", 1, 0, -60], ["B", 1, 1, 0], ["C", 0, null, 0]]);
  ds = must(ds, "cycle_count", { location: "P" });
  assert.deepEqual(ds.inventory_docs!.at(-1)!.items!.map((i) => i.product), ["BOX"]);
});

test("STOCK-10 a place whose goods never moved is classed by what the plan needs from it", () => {
  // 10 cheese to sell: 200. They need 50 milk: 100. Cheese is the first two thirds (A), milk starts at 66.7 % (A too), boxes are not needed (C).
  const plan = runCycleCounts(dairy({ demand: [sold("SO1", 10, "2026-01-14", { location: "P" })] }), "P");
  assert.deepEqual(plan.rows.map((r) => [r.product, r.cls, r.used_value]), [["CHEESE", "A", 200], ["MILK", "A", 100], ["BOX", "C", 0]]);
  assert.match(plan.notes.join(" "), /what the plan needs/);
});

const making = (o: Record<string, unknown> = {}) => dairy({ location_products: [row("P", "MILK", 200), row("P", "CHEESE", 0), row("P", "BOX", 0)],
  receipts: [{ id: "M1", kind: "production", location: "P", product: "CHEESE", qty: 10, due_date: "2026-01-06", source: "MK" }, { id: "M2", kind: "production", location: "P", product: "CHEESE", qty: 10, due_date: "2026-01-07", source: "MK" }], ...o });

test("STOCK-11 the loss of a part is measured on orders that say what they used", () => {
  // 10 cheese need 50 milk. 60 were used: 1 − 50/60 = 16.67 % lost. The second order only repeats the parts list and is left out.
  let ds = must(making(), "receive", { order: "M1", usage: [{ product: "MILK", qty: 60 }] as never });
  ds = must(ds, "receive", { order: "M2" });
  const y = runActuals(ds).yields!;
  assert.equal(y.length, 1);
  assert.deepEqual([y[0].orders, y[0].made, y[0].planned, y[0].used, y[0].scrap_now, y[0].change], [1, 10, 50, 60, 0, true]);
  near(y[0].scrap_measured, 0.1667, 0.0001);
  assert.equal(stock(ds, "P", "MILK").master_on_hand, 90);
});

test("STOCK-12 a short receipt names the orders it leaves short, and shortening one frees its parts", () => {
  // M1 needs 50 milk on the 6th. 30 are there and 20 ordered; the farm brings 5 and that is all: 35, enough for 7.
  const ds = making({ location_products: [row("P", "MILK", 30), row("P", "CHEESE", 0)], receipts: [{ id: "R1", kind: "purchase", location: "P", product: "MILK", qty: 20, due_date: START, source: "PM" },
    { id: "M1", kind: "production", location: "P", product: "CHEESE", qty: 10, start_date: "2026-01-06", due_date: "2026-01-07", source: "MK", reservations: [{ location: "P", product: "MILK", qty: 50, date: "2026-01-06" }] }] });
  const r = postActual(ds, { action: "receive", order: "R1", qty: 5, final: true, date: START });
  assert.deepEqual(r.report.short_orders.map((s) => [s.order, s.part, s.needs, s.available, s.can_make]), [["M1", "MILK", 50, 35, 7]]);
  const m1 = must(r.dataset!, "shorten", { order: "M1", qty: 7 }).receipts!.find((x) => x.id === "M1")!;
  assert.deepEqual([m1.qty, m1.reservations![0].qty], [7, 35]);
});

test("STOCK-13 a reversed delivery comes back in its own batches and opens the order again", () => {
  let ds = must(cellar({ demand: [sold("SO1", 25)] }), "deliver", { order: "SO1", ship_from: "P" });   // 10 without a batch, 15 of B2
  const sale = ds.movements!.at(-1)!;
  ds = must(ds, "reverse", { movement: sale.id });
  assert.equal(stock(ds).lots.find((l) => l.batch === "B2")!.qty, 20);
  assert.equal(ds.demand!.find((d) => d.id === "SO1")!.qty, 15);
  assert.equal(stock(ds).master_on_hand, 50);
});

test("STOCK-14 every unit of a serialised product has its number, in and out", () => {
  let ds = dairy({ products: [{ id: "PUMP", name: "Pump", type: "FG", standard_cost: 100, serial_numbers: true }], location_products: [row("P", "PUMP", 0)], purchasing_sources: [], production_sources: [], demand: [{ id: "SO1", kind: "sales_order", location: "K", product: "PUMP", qty: 1, date: "2026-01-07" }] });
  ds = must(ds, "goods_in", { location: "P", product: "PUMP", qty: 3, serials: ["X1", "X2", "X3"], note: "Opening stock" });
  assert.deepEqual(stock(ds, "P", "PUMP").serials, ["X1", "X2", "X3"]);
  refused(ds, "deliver", { order: "SO1", ship_from: "P", serials: ["X9"] }, /X9/);
  ds = must(ds, "deliver", { order: "SO1", ship_from: "P", serials: ["X2"] });
  assert.deepEqual(stock(ds, "P", "PUMP").serials, ["X1", "X3"]);
  refused(ds, "goods_in", { location: "P", product: "PUMP", qty: 1, serials: ["X1"], note: "again" }, /X1/);
});

test("STOCK-15 the journal agrees with the stock after every posting, and says so when somebody typed over it", () => {
  let ds = must(cellar({ demand: [sold("SO1", 45)] }), "deliver", { order: "SO1", ship_from: "P" });
  ds = must(ds, "count", { counts: [{ location: "P", product: "CHEESE", qty: 14 }] as never });
  const codes = (x: Dataset) => validateDataset(x).issues.map((i) => i.code).filter((c) => /STOCK|NEGATIVE|MOVEMENT|BATCH/.test(c));
  assert.deepEqual(codes(ds), []);
  assert.deepEqual([stock(ds).movement_stock, stock(ds).difference], [14, 0]);
  ds.location_products!.find((x) => x.product === "CHEESE")!.on_hand = 20;   // 6 more than was ever posted
  assert.deepEqual(codes(ds), ["STOCK_NOT_SYNCED"]);
  assert.equal(stock(ds).difference, 6);
  // 10 there, 15 sold on the 6th, 20 received on the 8th: 5 below nothing on the 6th.
  const gap = dairy({ location_products: [row("P", "BOX", 15)], movements: [["opening", "2026-01-02", 10], ["sale", "2026-01-06", 15], ["receipt", "2026-01-08", 20]].map(([type, date, qty], i) => ({ id: `GM-0000${i + 1}`, type, date, qty, location: "P", product: "BOX" })) });
  assert.equal(stock(gap, "P", "BOX").negative_on, "2026-01-06");
});

const weekly = (o: Record<string, unknown> = {}) => cellar({ demand: [5, 12, 19].map((d) => ({ kind: "forecast", location: "K", product: "CHEESE", date: `2026-01-${String(d).padStart(2, "0")}`, qty: 70, period_days: 7 })),
  history: [["2026-01-06", 25], ["2026-01-13", 84]].map(([date, qty]) => ({ location: "K", product: "CHEESE", date, qty })), ...o });

test("STOCK-16 starting from a later day: the days gone leave the forecast and are measured, stock stays as posted", () => {
  // 70 a week is 14 on each of its 5 working days, as the plan spreads it. From Thursday the 8th: Monday to Wednesday (42)
  // are over against 25 sold; Thursday and Friday (28) stay, in a period of the 4 days left.
  const r = rollForward(weekly(), "2026-01-08");
  assert.deepEqual(r.dataset!.demand!.slice(0, 2).map((d) => [d.date, d.qty, d.period_days]), [["2026-01-08", 28, 4], ["2026-01-12", 70, 7]]);
  assert.deepEqual(r.report.accuracy.map((a) => [a.start, a.end, a.forecast, a.actual]), [[START, "2026-01-08", 42, 25]]);
  assert.equal(r.dataset!.location_products!.find((x) => x.location === "P" && x.product === "CHEESE")!.on_hand, 60);
});

test("STOCK-17 two weeks at once are measured week by week, and a week without any sales entered is not a miss", () => {
  // 70 against 25 and 70 against 84: errors 45 and 14 over 109 sold = 54.1 % off. One lump of 140 against 109 would say 28.4 %.
  const two = rollForward(weekly(), "2026-01-19");
  assert.deepEqual(two.report.accuracy.map((a) => [a.start, a.forecast, a.actual]), [[START, 70, 25], ["2026-01-12", 70, 84]]);
  near(runActuals(two.dataset!).accuracy.wmape, 59 / 109, 0.0005);
  const none = rollForward(weekly({ history: [] }), "2026-01-12");
  assert.deepEqual(none.report.accuracy, []);
  assert.match(none.report.warnings.join(" "), /No sales are recorded/);
});

test("STOCK-18 the plan never moves by itself: the same day is refused, an earlier one opens what was closed (weeks.test.ts)", () => {
  assert.throws(() => rollForward(weekly(), START), /starts on 2026-01-05 already/);
  assert.equal(rollForward(weekly(), "2026-01-01").dataset!.settings.planning_start, "2026-01-01");
  assert.throws(() => rollForward(weekly(), ""), /Pick the day/);
});

test("STOCK-19 the report of the roll shows what was posted in the days it closes", () => {
  // 45 of 50 delivered on the 6th: 60 → 15 at the plant, 50 → 5 open.
  const ds = must(cellar({ demand: [sold("SO1", 50)] }), "deliver", { order: "SO1", ship_from: "P", qty: 45, date: "2026-01-06" }), r = rollForward(ds, "2026-01-12").report;
  assert.deepEqual(r.stock, [{ location: "P", product: "CHEESE", before: 60, after: 15 }]);
  assert.deepEqual(r.orders.map((o) => [o.id, o.open_before, o.open_after, o.closed]), [["SO1", 50, 5, false]]);
  assert.match(r.warnings.join(" "), /1 customer order is past its date/);
});

test("STOCK-20 goods without an order change the stock and the books, and say why", () => {
  // 10 boxes worth 1 come in, 4 go to a fair: +10 and −4 in stock, the other side 6 in account 5240.
  let ds = must(dairy(), "goods_in", { location: "P", product: "BOX", qty: 10, note: "Samples" });
  ds = must(ds, "goods_out", { location: "P", product: "BOX", qty: 4, note: "Trade fair" });
  assert.equal(stock(ds, "P", "BOX").master_on_hand, 6);
  const books = buildAccountingView(ds);
  near(books.balances.find((b) => b.account === "5240")!.balance, -6);
  for (const c of books.checks) assert.ok(c.ok, `${c.what}: ${c.why}`);
  refused(ds, "goods_out", { location: "P", product: "BOX", qty: 7, note: "Trade fair" }, /6/);
  refused(ds, "goods_in", { location: "P", product: "BOX", qty: 7 }, /Say why/);
});

test("STOCK-21 a batch of milk is traced to the customer who ate the cheese", () => {
  // 100 of the farm's F7 come in; M1 uses 50 of it for cheese batch C1; Kumar gets 4 of C1.
  let ds = making({ location_products: [row("P", "MILK", 0), row("P", "CHEESE", 0)], demand: [sold("SO1", 4)] });
  ds.receipts!.push({ id: "R1", kind: "purchase", location: "P", product: "MILK", qty: 100, due_date: START, source: "PM" } as never);
  ds = must(ds, "receive", { order: "R1", batch: "MB", supplier_batch: "F7" });
  ds = must(ds, "receive", { order: "M1", batch: "C1", date: "2026-01-06" });
  ds = must(ds, "deliver", { order: "SO1", ship_from: "P", date: "2026-01-06" });
  const b = batchBook(ds).rows.find((r) => r.batch === "MB")!;
  assert.deepEqual([b.qty, b.value, b.days_left], [50, 100, 10]);
  assert.deepEqual(b.came.map((c) => [c.from, c.qty]), [["S", 100]]);
  assert.deepEqual(b.used.map((u) => [u.order, u.qty, u.batches]), [["M1", 50, ["C1"]]]);
  assert.deepEqual(b.customers.map((c) => [c.customer, c.product, c.batch, c.qty]), [["K", "CHEESE", "C1", 4]]);
});

test("STOCK-22 what the plan cannot use before its date is shown as left over, and bought again", () => {
  // 100 milk good until the 8th. 30 are used on the 7th, 50 on the 14th: 70 go off (140), and 50 are bought.
  const need = (qty: number, date: string) => ({ id: `SO${qty}`, kind: "sales_order", location: "P", product: "MILK", qty, date });
  const ds = dairy({ location_products: [row("P", "MILK", 100)], batches: [{ id: "OLD", product: "MILK", expires_on: "2026-01-08" }], movements: [{ id: "GM-00001", date: "2026-01-02", type: "opening", location: "P", product: "MILK", qty: 100, batch: "OLD" }], demand: [need(30, "2026-01-07"), need(50, "2026-01-14")], production_sources: [] });
  assert.deepEqual(batchBook(ds).unused, [{ location: "P", product: "MILK", qty: 70, value: 140 }]);
  near(buys(ds, "MILK"), 50);
});

test("STOCK-23 goods a customer sends back keep the batch and the date they were sold with", () => {
  // 25 sold: 10 without a batch, 15 of B2 (the 12th). 5 come back as B2: 10 there again, still good until the 12th. After that they are not sold.
  let ds = cellar({ demand: [sold("SO1", 35)] });
  const sell = (action: string, q: object) => { const r = salesAction(ds, { action, date: "2026-01-08", ...q } as never); assert.ok(r.report.ok, r.report.message); ds = r.dataset!; };
  ds = must(ds, "deliver", { order: "SO1", ship_from: "P", qty: 25 });
  sell("create_return", { customer: "K", product: "CHEESE", qty: 5, order: "SO1", stock_type: "unrestricted" });
  sell("receive_return", { id: "RET-00001" });
  const b2 = stock(ds).lots.find((l) => l.batch === "B2")!;
  assert.deepEqual([b2.qty, b2.expires_on], [10, "2026-01-12"]);
  // 35 sold are 10 without a batch, 20 of B2 and 5 of B1: which of the two comes back has to be said.
  ds = must(cellar({ demand: [sold("SO2", 35)] }), "deliver", { order: "SO2", ship_from: "P" });
  const two = salesAction(ds, { action: "create_return", date: "2026-01-09", customer: "K", product: "CHEESE", qty: 1, order: "SO2" } as never);
  assert.equal(two.report.ok, false);
  assert.match(two.report.message, /batches B2, B1\. Say which/);
});

// Kumar is a day's drive from the plant here, nothing more can be made, and only stock is promised.
const shelf = (demand: unknown[], o: Record<string, unknown> = {}) => cellar({ demand, production_sources: [], lanes: [{ id: "PK", origin: "P", destination: "K", modes: [{ mode: "road", transit_days: 1 }] }], promising: { ctp: false, confirm_beyond_rlt: false }, ...o });
const promised = (ds: Dataset) => runPromise(ds).orders.map((r) => [r.order, r.confirmed]);

test("STOCK-24 a promise does not count on a batch that has expired by the day it ships", () => {
  // Delivered Monday the 12th it ships Friday the 9th: 10 + 20 of B2 + 30 of B1 = 60 are all still good.
  assert.deepEqual(promised(shelf([sold("SO1", 60, "2026-01-12")])), [["SO1", 60]]);
  // Delivered Friday the 16th it ships on the 15th, and B2 went off after the 12th: 10 + 30 = 40.
  const late = runPromise(shelf([sold("SO1", 60, "2026-01-16")])).orders[0];
  assert.deepEqual([late.confirmed, late.unconfirmed], [40, 20]);
  assert.match(late.reason, /20 of the stock at P are past the expiry date by 2026-01-15/);
  // SO1 ships 25 on the 9th: the 10 without a batch and 15 of B2. The last 5 of B2 go off, so SO2 gets B1's 30, not 35.
  assert.deepEqual(promised(shelf([sold("SO1", 25, "2026-01-12"), sold("SO2", 35, "2026-01-16")])), [["SO1", 25], ["SO2", 30]]);
});

test("STOCK-25 what expires soon can still be promised for a day before that, without touching a later promise", () => {
  // Without the undated 10 there are 20 of B2 and 30 of B1. SO1 is promised B1 for the 15th. SO2 ships on the 9th: B2's 20 are free, no more.
  const ds = shelf([sold("SO1", 30, "2026-01-16"), sold("SO2", 30, "2026-01-12")]);
  ds.confirmations = [{ order: "SO1", ship_from: "P", ship_date: "2026-01-15", date: "2026-01-16", qty: 30 }] as never;
  ds.movements = ds.movements!.slice(1); ds.location_products = ds.location_products.map((r) => (r.product === "CHEESE" && r.location === "P" ? { ...r, on_hand: 50 } : r));
  const [one, two] = runPromise(ds).orders;
  assert.deepEqual([one.confirmed, two.confirmed, two.unconfirmed], [30, 20, 10]);
});

test("STOCK-26 a delivery on its way keeps as long as the product does, from the day it arrives", () => {
  // 100 milk (keeps 10 days) arrive on Tuesday the 6th: good until the 16th. Asked for at the plant on the 16th: 100. On the 19th: nothing.
  const milk = (date: string) => shelf([{ id: "M1", kind: "sales_order", location: "P", product: "MILK", qty: 100, date }], { purchasing_sources: [], receipts: [{ id: "R1", kind: "purchase", location: "P", product: "MILK", qty: 100, due_date: "2026-01-06", source: "S" }] });
  assert.deepEqual([promised(milk("2026-01-16")), promised(milk("2026-01-19"))], [[["M1", 100]], [["M1", 0]]]);
});

test("STOCK-27 a transfer that has arrived is a finished record, can be taken back, and keeps its number", () => {
  // 60 cheese at the plant, 100 at the depot. 35 leave the plant: 25 there, 35 on the way. They arrive: 135 at the depot.
  const start = cellar({ receipts: [{ id: "STO-0001", kind: "transfer", location: "D", product: "CHEESE", qty: 35, due_date: "2026-01-06", source: "PD" }], lanes: [{ id: "PD", origin: "P", destination: "D", modes: [{ mode: "truck_ftl", transit_days: 1 }] }] });
  start.location_products = start.location_products.map((r) => (r.location === "D" ? { ...r, on_hand: 100 } : r));
  const sent = must(start, "ship", { order: "STO-0001" }), here = must(sent, "receive", { order: "STO-0001" });
  assert.equal(stock(here, "D").master_on_hand, 135);
  // nothing about it is unfinished, so versions can be saved and the plan sees the whole company
  assert.deepEqual(validateDataset(here).set_aside, []);
  assert.deepEqual(readDataset({ dataset: here }, "refuse").closed_orders!.map((c) => [c.id, c.kind]), [["STO-0001", "transfer"]]);
  // the next transfer is number 2, also when only the goods movements still name number 1
  assert.equal(freeNumber(here, "STO"), "STO-0002");
  assert.equal(freeNumber({ ...here, closed_orders: [] }, "STO"), "STO-0002");
  // every piece taken back: 100 at the depot, 35 on the way on an open order for 35
  const pieces = here.movements!.filter((m) => m.type === "receipt" && m.reference === "STO-0001").map((m) => m.id);
  const back = pieces.reduce((ds, movement) => must(ds, "reverse", { movement }), readDataset({ dataset: here }, "drop") as Dataset);
  assert.deepEqual([stock(back, "D").master_on_hand, stock(back, "D").in_transit], [100, 35]);
  assert.deepEqual(back.receipts!.map((r) => [r.id, r.qty]), [["STO-0001", 35]]);
  assert.deepEqual(back.closed_orders, []);
  // where the transfer itself is gone from the records, the goods would be nowhere: refused
  refused({ ...here, closed_orders: [] }, "reverse", { movement: pieces[0] }, /neither here nor on the way/);
});
