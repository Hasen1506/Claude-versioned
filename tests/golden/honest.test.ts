// What something is worth, what a variant costs, what a price change does and how the plan holds: only from what the
// company entered. The working is in the comment above each case; the expected value comes from the working.
import assert from "node:assert/strict";
import test from "node:test";
import { runPlan } from "../../server/engine/core.ts";
import { canonicalPlanInput } from "../../server/engine/plan/input.ts";
import { planData } from "../../server/engine/plan/mrp.ts";
import { generateUblOrderXml } from "../../server/engine/portal.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { runPriceTest, slopeWithin } from "../../server/engine/priceTest.ts";
import { quantile, runRisk, shocked } from "../../server/engine/risk.ts";
import { unitValueOf } from "../../server/engine/unitvalue.ts";
import { commitVariantOrder, configureVariant } from "../../server/engine/variants.ts";
import { base, bom, buy, dem, lp, res, route, std, T } from "./fixtures.ts";

// ---- what one unit is worth ----
const made = (r: any = {}, o: any = {}) => base({
  location_products: [lp(), lp({ product: "RM" })], purchasing_sources: [buy({ product: "RM", id: "PR" })], resources: [res(r)],
  production_sources: [route({ components: [{ product: "RM", qty: 2 }] })], ...o,
});
// 2 parts at 10 + 1 hour at 100 = 120
T("HN-VALUE-MADE", 120, () => unitValueOf(made(), "P", "FG").value);
// the machine has no cost per hour: only the parts count, 2 x 10 = 20
T("HN-VALUE-NORATE", 20, () => unitValueOf(made({ cost_per_hour: 0 }), "P", "FG").value);
// bought at 10 with 10% duty = 11
T("HN-VALUE-DUTY", 11, () => unitValueOf(std({ purchasing_sources: [buy({ duty_rate: 0.1 })] }), "P", "FG").value);
// a selling price says nothing about cost: not known
T("HN-VALUE-PRICEONLY", [0, "none"], () => { const v = unitValueOf(base({ location_products: [lp()] }), "P", "FG"); return [v.value, v.basis]; });

// ---- variants ----
const heavy = { product: "FG", group: "Duty", code: "HD", name: "Heavy duty", price_delta: 30, add_product: "RM", add_qty: 1, material_factor: null, cost_delta: 5 };
const shop = (o: any = {}) => made({}, {
  variant_options: [heavy], location_products: [lp(), lp({ product: "RM", on_hand: 100 })],
  lanes: [{ id: "L", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: 2 }] }], ...o,
});
const pick = { product: "FG", selections: { Duty: "HD" }, qty: 10, customer: "C" };
// price 100 + 30 = 130; cost 3 parts x 10 + 1 h x 100 + 5 = 135; 10 pieces take 30 parts, of which 100 are in stock
T("HN-VARIANT", { price: 130, cost: 135, parts: [["RM", 30, 100]] }, () => {
  const c = configureVariant(shop(), pick);
  return { price: c.unit_price, cost: c.unit_cost, parts: c.parts.map((p: any) => [p.product, p.required, p.on_hand]) };
});
// all standard: price 100, cost 2 x 10 + 100 = 120, 20 parts
T("HN-VARIANT-STANDARD", [100, 120, 20], () => { const c = configureVariant(shop(), { ...pick, selections: {} }); return [c.unit_price, c.unit_cost, c.parts[0].required]; });
// the added part has no cost: the variant's cost is not known, and the part is named
T("HN-VARIANT-NOCOST", [null, ["Lid"]], () => {
  const d = shop({ variant_options: [{ ...heavy, add_product: "LID" }] }); d.products.push({ id: "LID", name: "Lid", type: "RM" });
  const c = configureVariant(d, pick); return [c.unit_cost, c.missing_costs];
});
test("a variant order is taken like any other order, and one the company does not offer is refused", () => {
  const r = commitVariantOrder(shop(), { ...pick, due_date: "2027-02-01" });
  const order: any = r.dataset.demand!.find((d) => d.id === r.order);
  assert.deepEqual([order.product, order.qty, order.location, order.date], ["FG-CFG-HD", 10, "C", "2027-02-01"]);
  assert.throws(() => configureVariant(shop(), { ...pick, selections: { Duty: "XX" } }), /no option XX/);
  assert.throws(() => commitVariantOrder(shop(), { ...pick, customer: "" }), /customer/);
});

// ---- how the plan holds ----
const quiet = { trials: 5, demand_cv: 0, supplier_late_prob: 0, lane_late_prob: 0, machine_loss_prob: 0 };
// bought in 7 days, wanted in 14. The supplier is surely 14 days late: 21 days, so all 100 are late, worth 100 x 100
T("HN-RISK-SUPPLIER", { now: 1, then: 0, value: 10000, cause: ["supplier", 1] }, async () => {
  const r = await runRisk(std(), { ...quiet, supplier_late_prob: 1, supplier_late_days: 14 });
  return { now: r.baseline.on_time, then: r.on_time.p50, value: r.late_value.p50, cause: [r.causes[0].id, r.causes[0].on_time_loss] };
});
// 5 days late: 12 days, still in time. Nothing is lost, and nothing is said to be
T("HN-RISK-ABSORBED", [1, 0], async () => { const r = await runRisk(std(), { ...quiet, supplier_late_prob: 1, supplier_late_days: 5 }); return [r.on_time.p5, r.late_value.p95]; });
// an order already on its way for 01-13 arrives 01-27 when the supplier is 14 days late; a new one would need 21 days
T("HN-RISK-OPENORDER", 0, async () => (await runRisk(std({ receipts: [{ id: "PO1", kind: "purchase", location: "P", product: "FG", qty: 100, due_date: "2027-01-13", source: "SUP" }] }),
  { ...quiet, supplier_late_prob: 1, supplier_late_days: 14 })).on_time.p50);
// 40 hours before Monday 01-11 on a machine with 8 h x 5 days = 40 h: just fits. With half the hours, 4 h a day,
// Mon 4 to Fri 8 and the day itself, Mon 11, make 6 x 4 = 24 of the 40: 0.6 on time
T("HN-RISK-MACHINE", [1, 0.6], async () => {
  const r = await runRisk(base({ settings: { capacity_constrained: true }, location_products: [lp()], resources: [res()], production_sources: [route()], demand: [dem(40, "2027-01-11")] }),
    { ...quiet, machine_loss_prob: 1, machine_loss: 0.5 });
  return [r.baseline.on_time, r.on_time.p50];
});
// the forecast doubles, 100 to 200; the order of 30 is part of it and keeps its 30: 200 in all, 30 of it ordered
T("HN-RISK-DEMAND", [200, 30], () => {
  const d = canonicalPlanInput(std({ demand: [dem(100, "2027-01-18", { kind: "forecast" }), dem(30, "2027-01-18")] }));
  const { plan } = planData(shocked(d, { demand: new Map([["FG", 2]]), suppliers: new Set(), lanes: new Set(), machines: new Set() }, {} as never));
  return [plan.kpis.independent_demand, plan.requirements.filter((r) => r.kind === "sales_order").reduce((s, r) => s + r.qty, 0)];
});
// 4 runs 0, 10, 20, 30: the middle is 15; 95% of the way is 2.85 steps = 28.5
T("HN-RISK-QUANTILE", [15, 28.5], () => [quantile([30, 0, 20, 10], 0.5), Math.round(quantile([30, 0, 20, 10], 0.95) * 100) / 100]);
test("the risk test starts from the plan every screen shows, and gives the same answer twice", async () => {
  const d = bom({}, {}, { demand: [dem(100, "2027-01-11"), dem(50, "2027-01-25", { kind: "forecast" })] });
  const a = await runRisk(d, { trials: 20 }), b = await runRisk(d, { trials: 20 });
  assert.equal(a.baseline.on_time, runPlan(d).kpis.on_time_fill_rate);
  assert.deepEqual({ ...a, elapsed_ms: 0 }, { ...b, elapsed_ms: 0 });
});
// no selling price: units are late, the money is not known and the product is named
T("HN-RISK-NOPRICE", [100, null, ["FG"]], async () => {
  const r = await runRisk(std({ products: [{ id: "FG", type: "FG" }] }), { ...quiet, supplier_late_prob: 1, supplier_late_days: 14 });
  return [r.products[0].late_units, r.products[0].late_value, r.unpriced];
});

// ---- price and promotion ----
const sells = (o: any = {}) => std({ demand: [dem(100, "2027-01-18", { kind: "forecast" })], ...o });
// 20% off at 1% more per 1%: 100 / 0.8 = 125 units. Sales 125 x 80 - 100 x 100 = 0. Cost 10: 125 x 70 - 100 x 90 = -250.
// To earn 90 x 100 again at 70 each takes 9000 / 70 = 128.57 units: 28.6% more
T("HN-PRICE-PROMO", { units: 125, sales: 0, margin: -250, even: 28.6, basis: "assumed" }, () => {
  const r = runPriceTest(sells(), { promo_discount_pct: 20, assumed_response: 1 });
  return { units: r.totals.new_qty, sales: r.totals.revenue_change, margin: r.totals.margin_change, even: r.break_even_pct, basis: r.rows[0].response_basis };
});
const weeks = (n: number, f: (i: number) => any) => Array.from({ length: n }, (_, i) => {
  const d = new Date("2026-10-05T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 7 * i);
  return { location: "P", product: "FG", date: d.toISOString().slice(0, 10), ...f(i) };
});
// price 10 sells 400, price 20 sells 100: double the price, a quarter of the units = -2 for 1%.
// 25% dearer: 100 x 1.25^-2 = 64
T("HN-PRICE-MEASURED", [-2, "measured", 64], () => {
  const r = runPriceTest(sells({ history: weeks(10, (i) => (i % 2 ? { price: 20, qty: 100 } : { price: 10, qty: 400 })) }), { price_change_pct: 25 });
  return [r.rows[0].response, r.rows[0].response_basis, r.rows[0].new_qty];
});
// dearer weeks sold more (a season, not the price): no price effect is measured, and none is made up from it
T("HN-PRICE-WRONGWAY", "assumed", () => runPriceTest(sells({ history: weeks(10, (i) => (i % 2 ? { price: 20, qty: 400 } : { price: 10, qty: 100 })) }), {}).rows[0].response_basis);
// Another product of the family sold 80 in the 3 promotion weeks and 100 in the others: -20%. A product of another
// family has no number at all
const family = (history: any[]) => sells({
  products: [{ id: "FG", type: "FG", price: 100, family: "A" }, { id: "FG2", type: "FG", price: 100, family: "A" }, { id: "FG3", type: "FG", price: 100, family: "B" }],
  location_products: ["FG", "FG2", "FG3"].map((product) => lp({ product })), purchasing_sources: ["FG", "FG2", "FG3"].map((product) => buy({ product, id: `PU-${product}` })),
  demand: ["FG", "FG2", "FG3"].map((product) => dem(100, "2027-01-18", { product, kind: "forecast" })), history,
});
T("HN-PRICE-SIDE", [["FG2", "measured", 80], ["FG3", "other_family", 100]], () => {
  const h = weeks(10, (i) => ({ qty: i < 3 ? 200 : 100, promo: i < 3 })), s = weeks(10, (i) => ({ product: "FG2", qty: i < 3 ? 80 : 100 }));
  return runPriceTest(family([...h, ...s]), { promo_product: "FG", promo_discount_pct: 20 }).rows.filter((r) => r.product !== "FG").map((r) => [r.product, r.side, r.new_qty]);
});
// no promotion in the past: nothing is known about the other product, so it stays at 100
T("HN-PRICE-NOSIDE", ["not_measured", 100], () => {
  const r = runPriceTest(family([]), { promo_product: "FG", promo_discount_pct: 20 }).rows.find((x) => x.product === "FG2")!; return [r.side, r.new_qty];
});
// no price and no cost: units only, both counted as left out
T("HN-PRICE-UNKNOWN", [null, null, 1, 0], () => {
  const r = runPriceTest(sells({ products: [{ id: "FG", type: "FG" }] }), { price_change_pct: 10 }); return [r.rows[0].revenue_change, r.rows[0].margin_change, r.totals.without_price, r.totals.revenue_change];
});
// an order already taken keeps its price and quantity: only the open 70 of the forecast of 100 react; 10% off at 1: 70 / 0.9 = 77.78
T("HN-PRICE-ORDERS", [70, 77.78], () => {
  const r = runPriceTest(sells({ demand: [dem(100, "2027-01-18", { kind: "forecast" }), dem(30, "2027-01-18")] }), { price_change_pct: -10, assumed_response: 1 }); return [r.totals.qty, r.totals.new_qty];
});
// two shops, a big one and a small one, both with sales falling 2% for 1%: comparing them with each other would hide it
T("HN-SLOPE-WITHIN", -2, () => slopeWithin([0, 1, 2, 3].flatMap((x) => [{ group: "big", x, y: 100 - 2 * x }, { group: "small", x: x + 10, y: 50 - 2 * x }]))!.slope);

// ---- the order sent to a supplier ----
test("a purchase order message carries the order's own price and currency, and no price where none was agreed", () => {
  const d = std({ receipts: [{ id: "L1", kind: "purchase", location: "P", product: "FG", qty: 10, due_date: "2027-01-18", source: "SUP", po: "PO-1", price: 7.125 },
    { id: "L2", kind: "purchase", location: "P", product: "RM", qty: 5, due_date: "2027-01-18", source: "SUP", po: "PO-2" }],
  products: [{ id: "FG", type: "FG", standard_cost: 3 }, { id: "RM", type: "RM", standard_cost: 4 }],
  purchase_orders: [{ id: "PO-1", supplier: "SUP", location: "P", order_date: "2027-01-04", currency: "USD" }, { id: "PO-2", supplier: "SUP", location: "P", order_date: "2027-01-04" }] });
  const one = generateUblOrderXml(d, "PO-1"), two = generateUblOrderXml(d, "PO-2");
  // 10 x 7.125 = 71.25 dollars
  assert.match(one, /<cbc:PriceAmount currencyID="USD">7\.125</);
  assert.match(one, /<cbc:PayableAmount currencyID="USD">71\.25</);
  assert.doesNotMatch(two, /PriceAmount|PayableAmount|LineExtensionAmount/);
});

// ---- the first order for a product at a warehouse that never had it ----
// Nothing in stock. Bought at P in 7 days (Mon 4 to Mon 11 Jan), 2 days to the DC (13 Jan), 1 day to the customer (14 Jan)
T("HN-PROMISE-FIRSTTIME", [[10, "2027-01-14", "ctp", "DC"]], () => {
  const d = base({ location_products: [lp()], purchasing_sources: [buy()], lanes: [
    { id: "L1", origin: "P", destination: "DC", products: ["FG"], modes: [{ mode: "road", transit_days: 2 }] },
    { id: "L2", origin: "DC", destination: "C", modes: [{ mode: "road", transit_days: 1 }] }] });
  const r = runPromise(d, "check", [{ id: "", location: "C", product: "FG", qty: 10, date: "2027-01-05", priority: 3, kind: "sales_order" }] as never);
  return r.checked!.lines.map((l) => [l.qty, l.date, l.method, l.ship_from]);
});
