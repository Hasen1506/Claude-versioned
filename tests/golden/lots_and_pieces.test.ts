// How much one order is for: a rounding of our own beside the supplier's pack, and goods for a delivery that serves an order
// and a forecast. And how far an ordinary week lies from its forecast.
// Worked by hand on the companies of fixtures.ts: P buys FG from SUP in 7 days, the plan starts on Monday 4 January 2027.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runPlan } from "../../server/engine/core.ts";
import { createOneOffPo, createPurchaseOrders } from "../../server/engine/buying.ts";
import { runForecast } from "../../server/engine/forecast.ts";
import { base, buy, dem, lp } from "./fixtures.ts";

const plan = (ds: any) => { const p = runPlan(ds); assert.ok(p.ok, JSON.stringify(p.issues.filter((i) => i.severity === "error"))); return p; };

// ---- our step beside the supplier's pack ----
const bought = (need: number, lot: object, pack: number, moq = 0) => {
  const p = plan(base({ location_products: [lp({ lot_sizing: { policy: "L4L", ...lot } })], purchasing_sources: [buy({ rounding_qty: pack, moq })], demand: [dem(need, "2027-01-18")] }));
  return { lots: p.orders.map((o) => o.qty).sort((a, b) => b - a), told: p.exceptions.some((e) => e.code === "ROUNDING_NOT_KEPT") };
};
for (const [what, need, lot, pack, lots, told] of [
  // 25 and 12 share only 300. For 30 that is ten times the need, so the supplier's packs alone count: 3 x 12 = 36.
  ["30 in steps of 25 and packs of 12", 30, { rounding_qty: 25 }, 12, [36], true],
  // 290 is close to the 300 both agree on: 10 more than needed, less than one step of 25.
  ["290 in steps of 25 and packs of 12", 290, { rounding_qty: 25 }, 12, [300], false],
  // 301: the next shared amount is 600, 299 too many; 26 packs are 312.
  ["301 in steps of 25 and packs of 12", 301, { rounding_qty: 25 }, 12, [312], true],
  // 50 is no multiple of 24 and shares 600: 30 is 2 packs, 48.
  ["30 in steps of 50 and packs of 24", 30, { rounding_qty: 50 }, 24, [48], true],
  // one is a multiple of the other: both are kept, 30 becomes 36.
  ["30 in steps of 36 and packs of 12", 30, { rounding_qty: 36 }, 12, [36], false],
  // at least 70, at most 100. 20 and 12 share 60: 120, and in lots of 60 below the minimum. 6 packs are 72.
  ["60, at least 70 and at most 100, in steps of 20 and packs of 12", 60, { rounding_qty: 20, min_qty: 70, max_qty: 100 }, 12, [72], true],
  // the same limits for 200: 17 packs are 204, at most 8 packs (96) an order: 96, 96, and the last 12 raised to 72.
  ["200, at least 70 and at most 100, in steps of 20 and packs of 12", 200, { rounding_qty: 20, min_qty: 70, max_qty: 100 }, 12, [96, 96, 72], true],
] as [string, number, object, number, number[], boolean][]) {
  test(`LOTS-01 ${what}: ${lots.join(" + ")}`, () => { assert.deepEqual(bought(need, lot, pack), { lots, told }); });
}

test("LOTS-02 a pack that no whole number of pieces fills doesn't stop the plan", async () => {
  // A third of a piece per pack, and whole pieces: 30 is 90 packs.
  assert.deepEqual(bought(30, {}, 1 / 3).lots, [30]);
  const { applyModifiers } = await import("../../server/engine/plan/lotsize.ts");
  assert.deepEqual(applyModifiers(1.2, { mins: [], roundings: [1, 1 / 3], maxes: [] }), [2]);
  assert.deepEqual(applyModifiers(2.2, { mins: [], roundings: [2, 1 / 3], maxes: [] }), [4]);
  assert.deepEqual(applyModifiers(1.5, { mins: [], roundings: [1, 1 / 3, 2], maxes: [] }), [2]);
  // 100 pieces in 3 packs: 33.333... a pack, and nobody sends a part of a piece. 10 take one pack, 34; 40 take two, 68. Not 10, which is no pack, and not the
  // 33,333,333 that 33.333333 and 1 share.
  assert.deepEqual([bought(10, {}, 100 / 3).lots, bought(40, {}, 100 / 3).lots], [[34], [68]]);
});

// ---- a pack typed as a decimal ----
const packs = (need: number, pack: number, unit: string, o: any = {}) => base({
  products: [{ id: "FG", type: "FG", price: 100, base_uom: unit }], location_products: [lp({ lot_sizing: { policy: "L4L", ...o.lot } })],
  purchasing_sources: [buy({ rounding_qty: pack, ...o.source })], demand: [dem(need, "2027-01-18")], settings: o.settings });
const lotsOf = (ds: any) => plan(ds).orders.map((o) => o.qty);

for (const [pack, need, order, why] of [
  [33.33, 10, 34, "one pack, and a part of a piece is a piece; not 100 packs, the 3,333 that 33.33 and 1 share"],
  [33.33, 40, 68, "two packs of 34"],
  [33.3, 10, 34, "typed with one decimal: the same pack"],
  [16.67, 40, 51, "100 pieces in 6 packs: three of 17"],
  [66.67, 10, 67, "200 pieces in 3 packs"],
  [8.33, 10, 18, "100 pieces in 12 packs: two of 9"],
  [14.29, 100, 105, "100 pieces in 7 packs: seven of 15"],
  [0.33, 10, 10, "less than a piece a pack: any number of pieces can be had"],
  [2.5, 5, 5, "two packs are 5 exactly, and not the 6 of two packs of 3"],
  [12.5, 50, 50, "four packs are 50 exactly, and not 52"],
  [24, 30, 48, "a whole pack is as it was: two"],
] as [number, number, number, string][]) {
  test(`LOTS-05 ${need} pieces in packs of ${pack}: ${order} (${why})`, () => { assert.deepEqual(lotsOf(packs(need, pack, "PC")), [order]); });
}

for (const [unit, pack, need, order] of [
  ["KG", 33.33, 10, 33.33], ["KG", 33.33, 40, 66.66], ["KG", 0.75, 10, 10.5] /* 14 bags */, ["L", 2.5, 3, 5], ["L", 12.5, 10, 12.5],
] as [string, number, number, number][]) {
  test(`LOTS-06 ${need} ${unit} in packs of ${pack} stay ${order}: what is weighed or poured needs no whole number`, () => {
    const ds = packs(need, pack, unit), p = plan(ds), made = createPurchaseOrders(ds, p.orders.map((o) => ({ id: o.id })), "2027-01-04");
    assert.deepEqual([p.orders.map((o) => o.qty), made.dataset.receipts!.map((r) => r.qty)], [[order], [order]]);
  });
}

test("LOTS-07 the purchase order asks for what the plan said, and the plan then wants nothing more", () => {
  // 34 planned. In packs of 33.33 they would be two packs, 66.66: the order counts the pack as the plan does.
  const ds = packs(10, 33.33, "PC"), made = createPurchaseOrders(ds, plan(ds).orders.map((o) => ({ id: o.id })), "2027-01-04");
  assert.deepEqual(made.dataset.receipts!.map((r) => r.qty), [34]);
  assert.deepEqual(lotsOf(made.dataset), []);
  // typed by hand: 10 become a pack, 35 become two
  const byHand = (qty: number) => createOneOffPo(ds, "PU", qty, "2027-01-18", "2027-01-04").dataset.receipts!.map((r) => r.qty);
  assert.deepEqual([byHand(10), byHand(35)], [[34], [68]]);
});

test("LOTS-08 packs of 33.33 within an order of 100 at most, and within 100 a week from the supplier", () => {
  // 200 take six packs of 34, 204. Three packs are 102, over 100, so two packs an order: 68 + 68 + 68.
  assert.deepEqual(lotsOf(packs(200, 33.33, "PC", { lot: { max_qty: 100 } })), [68, 68, 68]);
  const weekly = lotsOf(packs(200, 33.33, "PC", { source: { capacity_per_week: 100, lead_time_days: 1 }, settings: { capacity_constrained: true } }));
  assert.ok(weekly.every((q) => q % 34 === 0), `whole packs: ${weekly}`);
  assert.equal(weekly.reduce((a, b) => a + b, 0), 204);
});

test("LOTS-09 clean decimal pack of 2.5 on whole pieces stays consistent for orderable component sizing", () => {
  const ds = base({
    products: [{ id: "FG", type: "FG", price: 100, base_uom: "PC" }, { id: "SUB", type: "RM", base_uom: "PC" }],
    location_products: [lp({ lot_sizing: { policy: "L4L" } }), lp({ product: "SUB", lot_sizing: { policy: "L4L" } })],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "SUB", qty: 1 }], operations: [] }],
    purchasing_sources: [buy({ id: "PU_SUB", product: "SUB", rounding_qty: 2.5 })],
    demand: [dem(10, "2027-01-18")],
  });
  const p = plan(ds);
  const sub = p.orders.filter((o) => o.product === "SUB").map((o) => o.qty);
  assert.deepEqual(sub, [10]);
  const made = createPurchaseOrders(ds, p.orders.filter((o) => o.kind === "buy").map((o) => ({ id: o.id })), "2027-01-04");
  assert.deepEqual(made.dataset.receipts!.map((r) => r.qty), [10]);
});

// ---- assemble to order: a load for an order and a forecast ----
test("LOTS-03 what a delivery that can start takes along can be made", () => {
  // DC orders FG from P in lots of 8 and has an order for 4 of a forecast of 8 that week, so 4 are still forecast: one load of 8, which the order lets
  // start. P makes the 8 for it in one run, and none of them waits for an order.
  const p = plan(base({
    location_products: [lp({ location: "DC", strategy: "ATO", lot_sizing: { policy: "L4L", rounding_qty: 8 } }), lp({ strategy: "ATO" }), lp({ product: "RM", on_hand: 100 })],
    lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck", transit_days: 1 }] }],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 1 }], operations: [] }],
    demand: [dem(4, "2027-01-20", { id: "SO", location: "DC" }), dem(8, "2027-01-20", { id: "FC", location: "DC", kind: "forecast" })],
  }));
  const of = (kind: string) => p.orders.filter((o) => o.kind === kind).map((o) => [o.qty, o.convertible]);
  assert.deepEqual(of("transfer"), [[8, true]]);
  assert.deepEqual(of("make"), [[8, true]]);
});

// ---- the spread of a forecast ----
test("LOTS-04 a past promotion, a stock-out and a one-off don't widen the range of an ordinary week", () => {
  // 40 weeks of 98 and 102 in turn. Any forecast of it lies between 98 and 102, so it misses an ordinary week by 4 at most.
  // One week 300 were sold in a promotion, in one 5 because the shelf was empty, in one 400 to somebody who came once.
  const start = Date.parse("2026-03-30"), day = (w: number) => new Date(start + w * 7 * 864e5).toISOString().slice(0, 10);
  const week = (i: number) => (i % 2 ? 102 : 98), odd: Record<number, number> = { 28: 300, 32: 5, 36: 400 };
  const of = (qty: (i: number) => number) => runForecast(base({
    history: Array.from({ length: 40 }, (_, i) => ({ location: "P", product: "FG", date: day(i), qty: qty(i), ...(i === 32 && qty(i) === 5 ? { stockout: true } : {}) })),
    events: [{ id: "E", name: "Offer", kind: "promo", start: day(28), end: day(28) }], forecasting: { period: "week" },
  })).series[0];
  const two = of((i) => (i === 36 ? undefined : odd[i]) ?? week(i));
  assert.deepEqual([28, 32].map((i) => two.history[i].flag), ["event", "stockout"]);
  assert.ok(two.sigma_one_step! <= 4, `misses an ordinary week by ${two.sigma_one_step}`);
  // The one-off is cut to the most an ordinary week could be, under 25 above the rest. At worst it is missed twice by 25, in
  // its week and the next, and the other 28 weeks or more by 4: the root of (2 * 625 + 28 * 16) / 30 is 7.5.
  const s = of((i) => odd[i] ?? week(i));
  assert.equal(s.history[36].flag, "outlier");
  assert.ok(s.history[36].cleaned - 98 <= 25);
  assert.ok(s.sigma_one_step! <= 7.6, `misses an ordinary week by ${s.sigma_one_step}`);
});
