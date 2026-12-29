// What a planner meets in an ordinary week must not break the plan: a run whose changeover starts the evening before, one
// record with a wrong date, a supplier who charges no tax, a price nobody filled in. Worked by hand on the companies of
// fixtures.ts: P buys FG from SUP in 7 days at 10, the plan starts on Monday 4 January 2027.
import assert from "node:assert/strict";
import { test } from "node:test";
import { datasetIn } from "../../server/api/reading.ts";
import { purchasingAction } from "../../server/engine/buying.ts";
import { runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { buyingRate, taxOf } from "../../server/engine/prices.ts";
import { salesAction } from "../../server/engine/selling.ts";
import { validateDataset } from "../../server/engine/validate.ts";
import { getExample } from "../../server/examples.ts";
import { bom, buy, dem, lp, std } from "./fixtures.ts";

const plan = (ds: any) => { const p = runPlan(datasetIn(structuredClone(ds))); assert.ok(p.ok, JSON.stringify(p.issues.filter((i) => i.severity === "error"))); return p; };
const orders = (ds: any) => plan(ds).orders.map((o) => `${o.kind} ${o.location} ${o.product} ${o.qty}`).sort();

test("ODD-01 a firm run whose changeover starts the evening before stays in the plan", () => {
  // 100 FG are made firm for 18 January. Their changeover starts at 20:49 on the 17th: 3.1765 hours before midnight of the
  // start day. The run still counts, so nothing more is made, and its 200 RM are bought.
  const run = { id: "WO-1", kind: "production", location: "P", product: "FG", qty: 100, ordered_qty: 100, start_date: "2027-01-18", due_date: "2027-01-18", source: "MK",
    start_hour: -3.1765, reservations: [{ location: "P", product: "RM", qty: 200, date: "2027-01-18" }] };
  const ds = bom({}, {}, { receipts: [run] });
  assert.deepEqual(validateDataset(ds).set_aside, []);
  assert.deepEqual(orders(ds), ["buy P RM 200"]);
});

test("ODD-02 with every order of the pump example made firm, the next plan makes none of them again", () => {
  const ds = getExample("chennai_port_pumps") as any, first = plan(ds), own = first.orders.filter((o) => o.kind === "make" && o.convertible);
  const firm = firmOrders(ds, { ids: own.map((o) => o.id) }).dataset as any;
  assert.ok(firm.receipts.some((r: any) => r.start_hour < 0), "the example has a changeover on the evening before");
  assert.deepEqual(validateDataset(firm).set_aside, []);
  assert.deepEqual(plan(firm).orders.filter((o) => o.kind === "make" && o.convertible).map((o) => `${o.product} ${o.qty}`), []);
});

// ---- one odd record: the plan is the one of the company without it, and the record is told ----
// 100 FG on 18 January, bought 7 days before: one order of 100.
const INV = { kind: "invoice", date: "2027-01-04", due_date: "2026-12-31", lines: [], payments: [] };
const SPAN = { valid_from: "2027-02-01", valid_to: "2027-01-01" };
for (const [what, code, more] of [
  ["a batch that expired before it was made", "INVALID_VALUE", { batches: [{ id: "B", product: "FG", made_on: "2027-01-04", expires_on: "2027-01-01" }] }],
  ["an event that ends before it starts", "INVALID_VALUE", { events: [{ id: "E", kind: "promo", start: "2027-01-20", end: "2027-01-10" }] }],
  ["a supplier's bill due before its date", "INVALID_VALUE", { supplier_invoices: [{ ...INV, id: "SI", supplier: "SUP" }] }],
  ["an invoice due before its date", "INVALID_VALUE", { invoices: [{ ...INV, id: "I", customer: "C", tax_rate: 0 }] }],
  ["a second source whose dates are swapped", "INVALID_VALUE", { purchasing_sources: [buy(), buy({ id: "PU2", ...SPAN })] }],
  ["a contract whose dates are swapped", "INVALID_VALUE", { contracts: [{ id: "K", supplier: "SUP", lines: [], ...SPAN }] }],
  ["equal limits for A and B products", "INVALID_VALUE", { forecasting: { abc_a: 0.8, abc_b: 0.8 } }],
  ["a supplier in dollars nothing is bought from", "FX_MISSING", { vendors: [{ supplier: "SUP2", currency: "USD" }] }],
  ["two changes of the forecast for one day", "DUP_ID", { overrides: [1, 2].map((qty) => ({ location: "P", product: "FG", date: "2027-01-11", qty })) }],
  ["an invoice kept twice", "DUP_ID", { invoices: [1, 2].map(() => ({ ...INV, due_date: "2027-01-31", id: "I", customer: "C", tax_rate: 0 })) }],
  ["an event kept twice", "DUP_ID", { events: [1, 2].map(() => ({ id: "E", kind: "promo", start: "2027-01-10", end: "2027-01-20" })) }],
] as [string, string, object][]) {
  test(`ODD-03 ${what} is told and doesn't stop the plan`, () => {
    const ds = std(more), found = validateDataset(ds).issues.filter((i) => i.code === code);
    assert.deepEqual(found.map((i) => i.severity), ["warning"]);
    assert.deepEqual(orders(ds), ["buy P FG 100"]);
  });
}

test("ODD-04 goods booked in on the day after they expired: the plan buys what is needed and warns", () => {
  // 40 come in on 4 January, good until the 3rd: they serve nobody, so all 100 are still bought.
  const ds = std({ receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "FG", qty: 40, ordered_qty: 40, due_date: "2027-01-04", source: "PU", price: 10 }] });
  const got = postActual(ds, { action: "receive", order: "PO-1", qty: 40, date: "2027-01-04", batch: "L1", expires_on: "2027-01-03" } as any);
  assert.ok(got.dataset, got.report.message);
  assert.deepEqual(orders(got.dataset), ["buy P FG 100"]);
});

test("ODD-05 what can't be valued or told apart still stops the plan", () => {
  const stops = (more: object) => validateDataset(std(more)).blocking;
  assert.equal(stops({ purchasing_sources: [buy({ currency: "USD" })] }), true);   // bought in dollars, no rate
  assert.equal(stops({ demand: [1, 2].map((k) => dem(50, `2027-01-1${k}`, { id: "FC", kind: "forecast" })) }), true);   // two forecast rows under one number
});

test("ODD-06 a forecast of less than a day is read as one day", () => {
  assert.deepEqual(orders(std({ demand: [dem(100, "2027-01-18", { id: "FC", kind: "forecast", period_days: 0 })] })), ["buy P FG 100"]);
});

test("ODD-07 a supplier's bill: the tax the page shows is the tax that is booked", () => {
  // 300 FG at 10 = 3,000. FG carries 18%. A supplier with 0% bills no tax, with 5% 150; without a rate the product's 18% count: 540.
  for (const [tax_rate, tax] of [[0, 0], [0.05, 150], [undefined, 540]] as const) {
    const ds = std({ products: [{ id: "FG", type: "FG", price: 100, tax_rate: 0.18 }], vendors: [{ supplier: "SUP", tax_rate }],
      purchase_orders: [{ id: "PO-1", kind: "standard", supplier: "SUP", location: "P", order_date: "2027-01-01", currency: "INR", approved: true, sent_on: "2027-01-01", approvals: [] }],
      receipts: [{ id: "PO-1-10", kind: "purchase", po: "PO-1", location: "P", product: "FG", qty: 0, ordered_qty: 300, due_date: "2027-01-04", price: 10, source: "PU" }],
      movements: [{ id: "M1", date: "2027-01-04", type: "receipt", location: "P", product: "FG", qty: 300, unit_cost: 10, reference: "PO-1-10", counterparty: "SUP" }] });
    const out = purchasingAction(ds, { action: "enter_invoice", date: "2027-01-04", lines: [{ id: "PO-1-10", qty: 300 }] } as any);
    assert.equal(out.dataset!.supplier_invoices![0].tax, tax, out.report.message);
    assert.equal(taxOf([{ amount: 3000, rate: buyingRate(ds, "SUP", "FG") }], Math.round), tax);   // the page's sum
  }
});

test("ODD-08 goods without a price are not billed for nothing", () => {
  // 10 FG delivered. No price on the order; the product's is 0, so the app asks for one. With 500 on the product and a
  // customer's row left at its default 0, less 10%: 10 * 450 = 4,500. A 0 typed on the order itself is free.
  const sold = (price: number, more: any = {}, order: any = {}) => {
    const ds = std({ products: [{ id: "FG", type: "FG", price }], location_products: [lp({ on_hand: 10 })], demand: [dem(10, "2027-01-04", { id: "SO-1", location: "C", ...order })],
      movements: [], ...more, lanes: [{ id: "L", origin: "P", destination: "C", modes: [{ mode: "truck", transit_days: 0 }] }] });
    const gone = postActual(ds, { action: "deliver", order: "SO-1", ship_from: "P", qty: 10, date: "2027-01-04" } as any);
    assert.ok(gone.dataset, gone.report.message);
    return salesAction(gone.dataset!, { action: "create_invoices", date: "2027-01-04" } as any);
  };
  const none = sold(0);
  assert.equal(none.dataset?.invoices?.length ?? 0, 0);
  assert.match(none.report.message, /price/);
  const line = (r: any) => r.dataset.invoices[0].lines.map((l: any) => [l.qty, l.price]);
  assert.deepEqual(line(sold(500, { customer_prices: [{ customer: "C", product: "FG", price: 0, discount: 0.1 }] })), [[10, 450]]);
  assert.deepEqual(line(sold(500, {}, { price: 0 })), [[10, 0]]);
});
