// Order to cash, worked by hand. The shop: plant P holds 100 A and 50 D and ships to customer K in one day.
// K pays 2 % less within 10 days, net 30, with 10 % tax and 5 % off everything. A is 90 to K, 80 from 20 a line; D is 20.
// The order used throughout: 25 A at 80 x 0.95 = 76 -> 1,900, and 10 D at 20 x 0.95 = 19 -> 190. Net 2,090, with tax 2,299.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAccountingView as runAccounting } from "../../server/engine/commercial.ts";
import { postActual } from "../../server/engine/execution.ts";
import { salesOrder } from "../../server/engine/orders.ts";
import { runPlan, validateDataset } from "../../server/engine/core.ts";
import { executeWarehouseAction } from "../../server/engine/operations.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { createQmLot, recordQmDecision } from "../../server/engine/quality.ts";
import { buildSalesView, salesAction, type SalesRequest } from "../../server/engine/selling.ts";
import type { Dataset } from "../../server/types.ts";

const START = "2026-01-05"; // a Monday
const LINES = [{ product: "A", qty: 25, date: "2026-01-08" }, { product: "D", qty: 10, date: "2026-01-08" }];
const near = (a: number | null | undefined, b: number, tolerance = 0.005) => assert.ok(a != null && Math.abs(a - b) <= tolerance, `${a} is not ${b}`);

function shop(limit: number | null = null): Dataset {
  return {
    settings: { planning_start: START, horizon_days: 56, bucket: "week", currency: "INR", default_lot_policy: "L4L" },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "S", name: "Supplier", type: "supplier" }, { id: "K", name: "Kumar Stores", type: "customer" }],
    products: [{ id: "A", name: "Tin of white", type: "FG", uom: "EA", price: 100, standard_cost: 40 }, { id: "D", name: "Drum of thinner", type: "FG", uom: "EA", price: 20, standard_cost: 12 }],
    location_products: [{ location: "P", product: "A", on_hand: 100 }, { location: "P", product: "D", on_hand: 50 }],
    lanes: [{ id: "PK", origin: "P", destination: "K", modes: [{ mode: "truck", transit_days: 1 }] }],
    purchasing_sources: [{ id: "PA", supplier: "S", product: "A", location: "P", price: 40, lead_time_days: 5 }, { id: "PD", supplier: "S", product: "D", location: "P", price: 12, lead_time_days: 5 }],
    customer_prices: [{ customer: "K", product: "A", price: 90, discount: 0, scales: [{ from_qty: 20, price: 80 }] }],
    payment_terms: [{ id: "2-10-30", name: "2 % 10 days, net 30", net_days: 30, discount_days: 10, discount: 0.02 }],
    customers: [{ customer: "K", payment_terms: "2-10-30", discount: 0.05, credit_limit: limit, tax_rate: 0.1 }],
  } as unknown as Dataset;
}
/** Do one step and carry on with the company it leaves. */
function step(ds: Dataset, action: string, more: object = {}) {
  const before = JSON.stringify(ds), r = salesAction(ds, { action, ...more } as SalesRequest);
  assert.equal(JSON.stringify(ds), before, "the company given is left as it was");
  assert.ok(r.report.ok && r.dataset, r.report.message);
  return { ds: r.dataset, report: r.report };
}
function refused(ds: Dataset, action: string, more: object, why: RegExp) {
  const r = salesAction(ds, { action, ...more } as SalesRequest);
  assert.equal(r.report.ok, false, r.report.message);
  assert.equal(r.dataset, null);
  assert.match(r.report.message, why);
}
const taken = (limit: number | null = null, d = shop(limit)) => step(d, "create_order", { customer: "K", lines: LINES, customer_ref: "PO-77" });
const shipped = (d = shop()) => step(step(taken(null, d).ds, "create_deliveries").ds, "issue", { id: "DL-00001" }).ds;
const line = (ds: Dataset, id: string) => ds.demand!.find((x) => x.id === id)!;
const onHand = (ds: Dataset, p: string) => ds.location_products!.find((x) => x.location === "P" && x.product === p)!.on_hand;

test("SELL-01 an order of two lines is priced by quantity scale and discount, and each line promised", () => {
  const { ds, report } = taken();
  assert.deepEqual([ds.sales_orders![0].id, ds.sales_orders![0].customer_ref, ds.sales_orders![0].credit_block], ["SO-00001", "PO-77", false]);
  near(line(ds, "SO-00001/10").price, 76);
  near(line(ds, "SO-00001/20").price, 19);
  for (const [id, qty] of [["SO-00001/10", 25], ["SO-00001/20", 10]] as const) near(ds.confirmations!.filter((c) => c.order === id).reduce((s, c) => s + c.qty, 0), qty);
  assert.match(report.message, /SO-00001 taken for Kumar Stores: 2 lines, ₹2,299\.00 with tax/);
  const v = buildSalesView(ds).orders[0];
  assert.deepEqual([v.status, v.lines.map((l) => l.id), v.payment_terms], ["open", ["SO-00001/10", "SO-00001/20"], "2 % within 10 days, net 30 days"]);
  near(v.lines[0].list_price, 80);
  near(v.value, 2090);
  // five tins are below the scale: 90 x 0.95 = 85.50
  near(line(step(ds, "create_order", { customer: "K", lines: [{ product: "A", qty: 5, date: "2026-01-09" }] }).ds, "SO-00002/10").price, 85.5);
});

test("SELL-02 an order over the credit limit is promised but cannot leave until someone releases it", () => {
  const { ds, report } = taken(1000);
  assert.ok(report.credit_block);
  assert.match(report.message, /Kumar Stores would owe ₹2,299\.00 against a credit limit of ₹1,000\.00/);
  near(ds.confirmations!.reduce((s, c) => s + c.qty, 0), 35);
  assert.deepEqual(buildSalesView(ds).to_deliver.map((t) => [t.order, t.credit_block]), [["SO-00001/10", true], ["SO-00001/20", true]]);
  refused(ds, "create_deliveries", {}, /held by the credit check/);
  refused(ds, "create_deliveries", { lines: [{ order: "SO-00001/10" }] }, /held by the credit check/);
  refused(ds, "issue", { order: "SO-00001/10", qty: 1 }, /held by the credit check/);
  assert.match(postActual(ds, { action: "deliver", order: "SO-00001/10", qty: 1 }).report.message, /held by the credit check/);
  assert.equal(buildSalesView(ds).orders[0].status, "credit block");
  const free = step(ds, "release_credit", { id: "SO-00001", by: "Asha" }).ds;
  assert.match(free.sales_orders![0].credit_note ?? "", /^Released by Asha/);
  assert.equal(free.customers![0].credit_limit, 1000, "releasing one order does not raise the limit");
  assert.equal(step(free, "create_deliveries").ds.deliveries![0].lines.length, 2);
  assert.ok(step(free, "create_order", { customer: "K", lines: [LINES[1]] }).report.credit_block, "the next order is checked again");
});

test("SELL-03 a quotation reserves nothing; won, it is an order at the quoted price; late or lost, it is not", () => {
  const { ds } = step(shop(), "create_quotation", { customer: "K", lines: [{ product: "A", qty: 10, date: "2026-01-12", price: 70 }] });
  assert.deepEqual([ds.quotations![0].id, ds.quotations![0].valid_to], ["QT-00001", "2026-02-04"]); // 5 January + 30 days
  near(ds.quotations![0].lines[0].list_price, 90);
  assert.equal((ds.demand ?? []).length + (ds.confirmations ?? []).length, 0);
  const won = step(ds, "win_quotation", { id: "QT-00001" }).ds;
  assert.deepEqual([won.quotations![0].status, won.quotations![0].order, won.sales_orders![0].quotation], ["won", "SO-00001", "QT-00001"]);
  near(line(won, "SO-00001/10").price, 70);
  refused(won, "win_quotation", { id: "QT-00001" }, /already won/);
  const late = step(shop(), "create_quotation", { customer: "K", lines: [{ product: "D", qty: 2 }], valid_to: "2026-01-06" }).ds;
  refused(late, "win_quotation", { id: "QT-00001", date: "2026-01-07" }, /ran out on 2026-01-06/);
  assert.equal(buildSalesView(late, "2026-01-07").quotations[0].status, "expired");
  assert.equal(step(late, "lose_quotation", { id: "QT-00001", reason: "price" }).ds.quotations![0].lost_reason, "price");
});

test("SELL-04 picked short, packed, shipped, signed for, billed for what left, and paid with the cash discount", () => {
  let { ds } = step(taken().ds, "create_deliveries");
  assert.deepEqual(ds.deliveries![0].lines.map((l) => [l.order, l.qty]), [["SO-00001/10", 25], ["SO-00001/20", 10]]);
  assert.equal(buildSalesView(ds).to_deliver.length, 0);
  refused(ds, "create_deliveries", { lines: [{ order: "SO-00001/10" }] }, /already on a delivery/);
  ds = step(ds, "pick", { id: "DL-00001", lines: [{ order: "SO-00001/20", picked: 8 }] }).ds;
  ds = step(ds, "pick", { id: "DL-00001", lines: [{ order: "SO-00001/10", picked: 25 }] }).ds;
  refused(ds, "pick", { id: "DL-00001", lines: [{ order: "SO-00001/10", picked: 26 }] }, /between 0 and 25/);
  refused(ds, "pack", { id: "DL-00001", packages: 0 }, /at least one package/);
  ds = step(ds, "pack", { id: "DL-00001", packages: 3, gross_kg: 410.5 }).ds;
  assert.equal(buildSalesView(ds).deliveries[0].status, "packed");
  refused(ds, "proof", { id: "DL-00001" }, /not been shipped/);
  ds = step(ds, "issue", { id: "DL-00001" }).ds;
  assert.deepEqual([onHand(ds, "A"), onHand(ds, "D")], [75, 42]);
  assert.deepEqual(ds.movements!.filter((m) => m.type === "sale").map((m) => [m.reference, m.qty]), [["SO-00001/10", 25], ["SO-00001/20", 8]]);
  refused(ds, "pick", { id: "DL-00001" }, /left on 2026-01-05 already/);
  assert.deepEqual(buildSalesView(ds).to_deliver.map((t) => [t.order, t.qty]), [["SO-00001/20", 2]]);
  const proof = step(ds, "proof", { id: "DL-00001", date: "2026-01-06", by: "R. Kumar", lines: [{ order: "SO-00001/10", received: 24 }] });
  assert.match(proof.report.message, /Signed for less: 1 Tin of white on SO-00001\/10/);
  ds = proof.ds;
  assert.deepEqual(buildSalesView(ds).to_bill.map((b) => [b.order, b.qty, b.value]), [["SO-00001/10", 25, 1900], ["SO-00001/20", 8, 152]]);

  // 1,900 + 152 = 2,052; tax 205.20; total 2,257.20; due 7 January + 30 = 6 February; discount until 17 January
  ds = step(ds, "create_invoices", { date: "2026-01-07" }).ds;
  const inv = buildSalesView(ds, "2026-01-07").invoices[0];
  assert.deepEqual([inv.id, inv.due_date, inv.discount_until], ["INV-00001", "2026-02-06", "2026-01-17"]);
  near(inv.net, 2052); near(inv.tax, 205.2); near(inv.total, 2257.2);
  // still open: 2 D x 19 x 1.1 = 41.80
  const k = buildSalesView(ds).customers.find((c) => c.customer === "K")!;
  near(k.open_orders, 41.8); near(k.to_bill, 0); near(k.receivable, 2257.2); near(k.exposure, 2299);
  // 98 % of 2,257.20 = 2,212.056 -> 2,212.06; the discount is the rest, 45.14
  refused(ds, "pay", { id: "INV-00001", date: "2026-01-15", amount: 2257.3 }, /2,257\.20 left to pay/);
  const paid = step(ds, "pay", { id: "INV-00001", date: "2026-01-15", reference: "UTR123" });
  assert.match(paid.report.message, /cash discount ₹45\.14; settled/);
  near(paid.ds.invoices![0].payments![0].amount, 2212.06);
  assert.equal(buildSalesView(paid.ds).invoices[0].status, "paid");
  refused(paid.ds, "pay", { id: "INV-00001", date: "2026-01-16" }, /already paid/);
  // the books: bank gets what was paid, revenue is 2,052 less the 45.14 given away, and nobody owes anything
  const books = runAccounting(paid.ds), balance = (code: string) => books.vouchers.flatMap((v) => v.lines).filter((l) => l.account === code).reduce((s, l) => s + l.debit - l.credit, 0);
  near(balance("1100"), 2212.06); near(balance("4100"), -2006.86); near(balance("1200"), 0); near(balance("2200"), -205.2);
});

test("SELL-05 tax per product, split CGST and SGST in the same state and IGST across states", () => {
  const d = shop();
  d.customers![0].tax_rate = null;
  Object.assign(d, { sales: { tax_rate: 0.18, tax_split: "gst" } });
  d.products![1].tax_rate = 0.12;
  d.settings!.company_tax_id = "27AAACM1234A1Z5";       // 27 is Maharashtra
  d.locations![2].tax_id = "27AAFCK9876B1Z2";
  const ds = shipped(d), invoiced = (x: Dataset) => { const v = buildSalesView(step(x, "create_invoices", { date: "2026-01-07" }).ds).invoices[0]; return { v, parts: v.tax_parts.map((t) => [t.name, t.rate, t.base, t.amount]) }; };
  // 190 at 12 % = 22.80 and 1,900 at 18 % = 342; halves 11.40 and 171. Total 2,090 + 364.80 = 2,454.80
  const same = invoiced(ds);
  assert.deepEqual(same.parts, [["CGST", 0.06, 190, 11.4], ["SGST", 0.06, 190, 11.4], ["CGST", 0.09, 1900, 171], ["SGST", 0.09, 1900, 171]]);
  near(same.v.total, 2454.8);
  // written as a state's name or its short form, Karnataka is not Maharashtra
  for (const region of ["KA", "Karnataka"]) {
    const other = structuredClone(ds);
    other.settings!.company_region = "MH";
    other.locations![2].region = region;
    assert.deepEqual(invoiced(other).parts, [["IGST", 0.12, 190, 22.8], ["IGST", 0.18, 1900, 342]]);
  }
  const near2 = structuredClone(ds);
  near2.settings!.company_region = "Maharashtra";
  near2.locations![2].region = "MH";
  assert.equal(invoiced(near2).parts.length, 4, "Maharashtra and MH are the same state");
  // an export: the customer's own 0 % goes before the products' rates
  const abroad = structuredClone(ds);
  abroad.customers![0].tax_rate = 0;
  assert.deepEqual([invoiced(abroad).v.tax, invoiced(abroad).parts], [0, []]);
});

test("SELL-05b goods that left on Wednesday can't be invoiced on Monday: the refusal says when, and Wednesday works", () => {
  // The plan starts on Monday 5 January; the delivery of 25 x 76 = 1,900 and 10 x 19 = 190 leaves on Wednesday 7 January.
  const ds = step(step(taken().ds, "create_deliveries").ds, "issue", { id: "DL-00001", date: "2026-01-07" }).ds;
  refused(ds, "create_invoices", { date: "2026-01-05" }, /left on 2026-01-07 or later.*Choose 2026-01-07/);
  const made = step(ds, "create_invoices", { date: "2026-01-07" }).ds, view = buildSalesView(made).invoices[0];
  assert.equal(made.invoices![0].date, "2026-01-07");
  near(view.net, 2090);
});

test("SELL-06 without a tax rate no tax is guessed", () => {
  const d = shop();
  d.customers![0].tax_rate = null;
  const r = step(shipped(d), "create_invoices");
  near(buildSalesView(r.ds).invoices[0].total, 2090);
  assert.match(r.report.message, /No tax rate is set/);
});

test("SELL-07 a late part payment takes no discount; the rest goes overdue and reaches the reminders", () => {
  // invoiced 5 January, due 4 February: 2,299 less 1,000 paid on the 20th leaves 1,299
  let ds = step(shipped(), "create_invoices").ds;
  ds = step(ds, "pay", { id: "INV-00001", amount: 1000, date: "2026-01-20" }).ds;
  const at = (day: string, x = ds) => buildSalesView(x, day).invoices[0];
  assert.deepEqual([at("2026-02-10").status, at("2026-02-10").days_overdue, at("2026-02-10").reminder_due], ["overdue", 6, 0]);
  near(at("2026-02-10").open, 1299);
  near(buildSalesView(ds, "2026-02-10").customers.find((c) => c.customer === "K")!.overdue, 1299);
  refused(ds, "cancel_invoice", { id: "INV-00001" }, /has a payment on it/);
  assert.equal(at("2026-02-12").reminder_due, 1);       // 8 days overdue: past 7
  ds = step(ds, "remind", { customer: "K", date: "2026-02-12" }).ds;
  assert.equal(at("2026-02-12").reminder_due, 0);
  refused(ds, "remind", { customer: "K", date: "2026-02-12" }, /due a payment reminder/);
  assert.equal(step(ds, "remind", { customer: "K", date: "2026-03-15" }).ds.invoices![0].reminder_level, 3); // 39 days: past 35
});

test("SELL-17 terms written as text are read for their days and never stop the plan", () => {
  for (const [terms, due] of [["Net 45", "2026-02-19"], ["COD", START], ["2/10 net 30", "2026-02-04"]] as const) {
    const d = shop();
    d.customers![0].payment_terms = terms;
    assert.equal(validateDataset(d).issues.filter((i) => i.severity === "error").length, 0);
    assert.equal(step(shipped(d), "create_invoices").ds.invoices![0].due_date, due);
  }
});

test("SELL-08 a cancelled invoice frees its goods to be billed again, once", () => {
  let ds = step(shipped(), "create_invoices").ds;
  refused(ds, "create_invoices", {}, /Nothing shipped is waiting/);
  ds = step(ds, "cancel_invoice", { id: "INV-00001", reason: "wrong address" }).ds;
  assert.equal(buildSalesView(ds).to_bill.length, 2);
  assert.equal(buildSalesView(ds).invoices[0].status, "cancelled");
  ds = step(ds, "create_invoices").ds;
  assert.equal(ds.invoices![1].id, "INV-00002");
  near(buildSalesView(ds).customers.find((c) => c.customer === "K")!.receivable, 2299);
  assert.equal(buildSalesView(ds).orders[0].status, "invoiced");
});

test("SELL-09 returned goods wait in inspection, and the credit note pays back what was billed, once", () => {
  let ds = step(shipped(), "create_invoices").ds;
  refused(ds, "create_return", { customer: "K", product: "A", qty: 30, order: "SO-00001/10" }, /25 of SO-00001\/10 were shipped/);
  ds = step(ds, "create_return", { customer: "K", product: "A", qty: 3, order: "SO-00001/10", reason: "dented" }).ds;
  refused(ds, "credit_return", { id: "RET-00001" }, /has not come back yet/);
  ds = step(ds, "receive_return", { id: "RET-00001", date: "2026-01-09" }).ds;
  assert.equal(onHand(ds, "A"), 78);                    // 100 - 25 + 3
  // the 3 may not be sold: 75 are ready
  const more = step(ds, "create_order", { customer: "K", lines: [{ product: "A", qty: 78, date: "2026-01-08" }] }).ds;
  assert.match(postActual(more, { action: "deliver", order: "SO-00002/10", qty: 78 }).report.message, /Only 75 of A at P are ready to use.*3 are in inspection or blocked/);
  assert.ok(postActual(more, { action: "deliver", order: "SO-00002/10", qty: 75 }).report.ok);
  // 3 x 76 x 1.1 = 250.80 off the 2,299 owed
  ds = step(ds, "credit_return", { id: "RET-00001", date: "2026-01-09" }).ds;
  const cn = buildSalesView(ds).invoices.find((i) => i.kind === "credit_note")!;
  assert.deepEqual([cn.id, ds.invoices![1].reference], ["CN-00001", "INV-00001"]);
  near(cn.total, 250.8);
  near(buildSalesView(ds).customers.find((c) => c.customer === "K")!.exposure, 2048.2);
  assert.equal(buildSalesView(ds).orders[0].lines[0].returned, 3);
  refused(ds, "credit_return", { id: "RET-00001" }, /already been credited/);
  refused(ds, "cancel_invoice", { id: "INV-00001" }, /has credit note CN-00001/);
  // the goods came back at cost: 28 tins less 3 -> 22 x 40 + 10 x 12 = 1,000 cost of sales
  const cost = runAccounting(ds).vouchers.flatMap((v) => v.lines).filter((l) => l.account === "5100").reduce((s, l) => s + l.debit - l.credit, 0);
  near(cost, 1000);
});

test("SELL-10 lines added to an order carry on its numbers; cancelling frees them; a blocked customer cannot order", () => {
  let ds = step(taken().ds, "add_lines", { id: "SO-00001", lines: [{ product: "D", qty: 4, date: "2026-01-09" }] }).ds;
  assert.deepEqual(ds.demand!.map((d) => d.id), ["SO-00001/10", "SO-00001/20", "SO-00001/30"]);
  assert.equal(ds.sales_orders!.length, 1);
  const waiting = step(ds, "create_deliveries").ds;
  refused(waiting, "cancel_order", { id: "SO-00001" }, /on delivery DL-00001/);
  ds = step(step(waiting, "cancel_delivery", { id: "DL-00001" }).ds, "cancel_order", { id: "SO-00001", reason: "changed their mind" }).ds;
  assert.equal(ds.demand!.length + ds.confirmations!.length, 0);
  assert.equal(buildSalesView(ds).orders[0].status, "cancelled");
  Object.assign(ds.customers![0], { blocked: true, block_reason: "unpaid since March" });
  refused(ds, "create_order", { customer: "K", lines: LINES }, /blocked for sales \(unpaid since March\)/);
});

test("SELL-11 a delivery takes only what is ready to pick, first to ship first served", () => {
  const d = shop();
  d.location_products![1].on_hand = 6;                  // 6 D for the 10 ordered
  const { ds, report } = step(taken(null, d).ds, "create_deliveries", { lines: [{ order: "SO-00001/20", qty: 10 }] });
  assert.equal(ds.deliveries![0].lines[0].qty, 6);
  assert.match(report.message, /6 of 10 Drum of thinner can be picked at Plant/);
  refused(ds, "create_deliveries", { lines: [{ order: "SO-00001/20" }] }, /Nothing can be picked/);   // the other 4 have no stock
});

test("SELL-12 lines that ship together are promised the day the last of them can ship", () => {
  const d = shop();
  d.location_products![1].on_hand = 0;                  // D must be bought: 5 days' lead time
  const r = step(d, "create_order", { customer: "K", lines: LINES, single_delivery: true });
  // bought today, D is there on Saturday the 10th; it reaches K on the next working day it can, Tuesday the 13th
  assert.deepEqual([...new Set(r.ds.confirmations!.map((c) => c.date))], ["2026-01-13"]);
  // A leaves on Monday the 12th, so nothing is due three days ahead of any earlier day, and then both are
  assert.deepEqual([buildSalesView(r.ds, "2026-01-08").to_deliver.length, buildSalesView(r.ds, "2026-01-09").to_deliver.length], [0, 2]);
});

test("SELL-13 after a part delivery the plan, a change and a promise all count from what was ordered", () => {
  // 25 ordered, 10 delivered: 15 are open. Changed to 20, 10 are open.
  let ds = postActual(taken().ds, { action: "deliver", order: "SO-00001/10", qty: 10 }).dataset!;
  assert.deepEqual([line(ds, "SO-00001/10").qty, line(ds, "SO-00001/10").ordered_qty], [15, 25]);
  const p = runPromise(ds, "entry").orders.find((o) => o.order === "SO-00001/10")!;
  near(p.lines.reduce((s, l) => s + l.qty, 0), 15);
  ds = salesOrder(ds, { action: "change", id: "SO-00001/10", changes: { qty: 20 } }).dataset!;
  assert.deepEqual([line(ds, "SO-00001/10").qty, line(ds, "SO-00001/10").ordered_qty], [10, 20]);
  assert.deepEqual([buildSalesView(ds).orders[0].lines[0].qty, buildSalesView(ds).orders[0].lines[0].delivered], [20, 10]);
});

test("SELL-14 a delivery taken back is open again, not while it is invoiced", () => {
  const ds = shipped(), sale = ds.movements!.find((m) => m.type === "sale" && m.product === "D")!.id;
  const back = postActual(ds, { action: "reverse", movement: sale }).dataset!;
  assert.equal(onHand(back, "D"), 50);
  assert.deepEqual(buildSalesView(back).to_deliver.map((t) => [t.order, t.qty]), [["SO-00001/20", 10]]);
  assert.deepEqual(buildSalesView(back).to_bill.map((b) => b.order), ["SO-00001/10"]);
  assert.match(postActual(step(ds, "create_invoices").ds, { action: "reverse", movement: sale }).report.message, /is on invoice INV-00001/);
});

test("SELL-15 blocked stock is not sold, promised or planned as if it were good", () => {
  // 100 A, 30 of them blocked. 80 wanted on 8 January: 70 ready, so 10 must be bought.
  const d = shop();
  (d.location_products![0] as { blocked_qty?: number }).blocked_qty = 30;
  const { ds } = step(d, "create_order", { customer: "K", lines: [{ product: "A", qty: 80, date: "2026-01-08" }] });
  near(ds.confirmations!.filter((c) => c.method === "atp").reduce((s, c) => s + c.qty, 0), 70);
  near(runPlan(ds).orders.filter((o) => o.product === "A" && o.kind === "buy").reduce((s, o) => s + o.qty, 0), 10);
  assert.match(step(ds, "create_deliveries", { lines: [{ order: "SO-00001/10", qty: 80 }] }).report.message, /70 of 80 .*\(30 blocked: release it first\)/);
});

test("SELL-16 reworked goods are counted once: blocked while being reworked, ready after, never doubled", () => {
  // 100 A, 20 inspected and all sent to rework: 80 ready, 20 coming back from rework, 100 in all.
  const lot = createQmLot(shop(), { location: "P", product: "A", qty: 20 } as Parameters<typeof createQmLot>[1]);
  let ds = lot.dataset!;
  ds = recordQmDecision(ds, { lot_id: ds.quality_lots![0].id, rework_qty: 20 } as unknown as Parameters<typeof recordQmDecision>[1]).dataset!;
  const row = () => ds.location_products![0] as { on_hand: number; blocked_qty?: number }, rework = ds.receipts!.find((r) => r.id.startsWith("RWK-"))!;
  assert.deepEqual([row().on_hand, row().blocked_qty], [100, 20]);
  ds = postActual(ds, { action: "receive", order: rework.id, qty: 20 }).dataset!;
  assert.deepEqual([row().on_hand, row().blocked_qty], [100, 0]);
});

test("SELL-16b reworked goods are planned for the day the inspector names, not for a guessed one", () => {
  // 20 of 100 go to rework, expected back on the 21st: the 20 are due on the 21st, and a day already past is refused.
  const lot = createQmLot(shop(), { location: "P", product: "A", qty: 20 } as Parameters<typeof createQmLot>[1]).dataset!, id = lot.quality_lots![0].id;
  const decide = (rework_ready: string) => recordQmDecision(lot, { lot_id: id, rework_qty: 20, rework_ready, date: "2026-01-12" });
  assert.deepEqual(decide("2026-01-21").dataset!.receipts!.filter((r) => r.id.startsWith("RWK-")).map((r) => [r.qty, r.due_date]), [[20, "2026-01-21"]]);
  for (const bad of ["2026-01-11", "2026-02-30", "soon"]) {
    const r = decide(bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.dataset, lot, "nothing is posted");
  }
});

test("SELL-18 what the warehouse picks is what the delivery ships, and nothing is picked twice", () => {
  // 25 A lie in two bins, 15 and 5: 20 can be picked, in two tasks. Confirming the first (15) puts 15 on the delivery, the second makes 20.
  const d = shop();
  d.location_products![0].on_hand = 100;
  d.storage_types = [{ location: "P", id: "SHELF", name: "Shelves" }] as never;
  d.bins = [{ location: "P", id: "B1", storage_type: "SHELF" }, { location: "P", id: "B2", storage_type: "SHELF" }] as never;
  d.movements = [["M1", "B1", 15], ["M2", "B2", 5]].map(([id, bin, qty]) => ({ id, date: START, type: "opening", location: "P", product: "A", qty, bin, to_bin: bin })) as never;
  let ds = step(taken(null, d).ds, "create_deliveries").ds;
  const act = (action: string, more: object = {}) => executeWarehouseAction(ds, action, { location: "P", ...more } as never);
  ds = act("wave").dataset;
  const picks = () => ds.warehouse_tasks!.filter((t) => t.product === "A");
  assert.deepEqual(picks().map((t) => t.qty), [15, 5]);
  assert.equal(act("wave", { deliveries: ["DL-00001"] }).report.tasks.length, 0, "a second wave has nothing more to pick");
  const lineA = () => ds.deliveries![0].lines.find((l) => l.product === "A")!;
  assert.equal(lineA().picked, null);
  ds = act("confirm", { task: picks()[0].id }).dataset;
  assert.equal(lineA().picked, 15);
  ds = act("confirm", { task: picks()[1].id }).dataset;
  assert.equal(lineA().picked, 20);
  assert.throws(() => act("cancel", { task: picks()[0].id }), /only an open task/);
  ds = step(ds, "issue", { id: "DL-00001" }).ds;
  assert.equal(onHand(ds, "A"), 80);
  assert.throws(() => act("polish"), /Nothing was changed/);
});
