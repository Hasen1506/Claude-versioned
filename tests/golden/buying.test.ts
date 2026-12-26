// Procure to pay, worked by hand. Plant P holds 100 A worth 40 each. Sunrise (S) sells A at 40, 38 from 100 a line; Tara (T)
// sells it at 42. Sunrise adds 10 % tax, gives 2 % for payment within 10 days, net 30, confirms orders within 3 days, may
// deliver 5 % more, and a line that comes 5 % short is done.
// The order used throughout: 50 A at 40 = 2,000, with tax 2,200.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runFinance } from "../../server/engine/analytics.ts";
import { createOneOffPo, createPurchaseOrders, invoiceBlocks, purchasingAction, type BuyingRequest } from "../../server/engine/buying.ts";
import { buildAccountingView } from "../../server/engine/commercial.ts";
import { runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { runValuationEngine } from "../../server/engine/operations.ts";
import { buildPortalView, generateUblOrderXml } from "../../server/engine/portal.ts";
import { runPurchasing } from "../../server/engine/planning.ts";
import { createQmLot, recordQmDecision } from "../../server/engine/quality.ts";
import type { Dataset } from "../../server/types.ts";
import { dice } from "./random.ts";

const START = "2026-01-05"; // a Monday
const near = (a: number | null | undefined, b: number) => assert.ok(a != null && Math.abs(a - b) <= 0.005, `${a} is not ${b}`);

function shop(o: Record<string, unknown> = {}, vendor: Record<string, unknown> = {}): Dataset {
  return {
    settings: { planning_start: START, horizon_days: 56, bucket: "week", currency: "INR", default_lot_policy: "L4L", fx_rates: { EUR: 90 } },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "S", name: "Sunrise", type: "supplier" }, { id: "T", name: "Tara", type: "supplier" }, { id: "K", name: "Kumar", type: "customer" }],
    products: [{ id: "A", name: "Tin", type: "RM", uom: "EA", standard_cost: 40 }],
    location_products: [{ location: "P", product: "A", on_hand: 100, unit_cost: 40 }],
    purchasing_sources: [{ id: "PA", supplier: "S", product: "A", location: "P", price: 40, lead_time_days: 5, price_scales: [{ from_qty: 100, price: 38 }] }, { id: "PT", supplier: "T", product: "A", location: "P", price: 42, lead_time_days: 2, priority: 2 }],
    payment_terms: [{ id: "2-10-30", name: "2 % 10 days, net 30", net_days: 30, discount_days: 10, discount: 0.02 }],
    vendors: [{ supplier: "S", payment_terms: "2-10-30", tax_rate: 0.1, confirmation_required: true, confirmation_days: 3, over_delivery_tolerance: 0.05, under_delivery_tolerance: 0.05, ...vendor }],
    demand: [], receipts: [], lanes: [], ...o,
  } as unknown as Dataset;
}
const act = (ds: Dataset, action: string, req: BuyingRequest = {}) => purchasingAction(ds, { action, date: START, ...req } as BuyingRequest);
const must = (ds: Dataset, action: string, req: BuyingRequest = {}): Dataset => { const r = act(ds, action, req); assert.ok(r.report.ok, r.report.message); return r.dataset!; };
const refused = (ds: Dataset, action: string, req: BuyingRequest, why: RegExp) => { const r = act(ds, action, req); assert.equal(r.report.ok, false, `${action} was accepted: ${r.report.message}`); assert.equal(r.dataset, null); assert.match(r.report.message, why); };
const order = (ds: Dataset, qty = 50, source = "PA") => { const r = createOneOffPo(ds, source, qty, "2026-01-19", START); assert.ok(r.report.ok, JSON.stringify(r.report.skipped)); return r.dataset!; };
const receive = (ds: Dataset, qty: number, date = "2026-01-12") => must(ds, "receive", { po: "PO-00001", date, lines: [{ id: "PO-00001-10", qty } as never] });
const bill = (ds: Dataset, qty: number, price?: number, date = "2026-01-12", more: BuyingRequest = {}) => must(ds, "enter_invoice", { date, lines: [{ id: "PO-00001-10", qty, price } as never], ...more });
const account = (ds: Dataset, code: string) => buildAccountingView(ds).balances.find((b) => b.account === code)?.balance ?? 0;
const booksAgree = (ds: Dataset) => { for (const c of buildAccountingView(ds).checks) assert.ok(c.ok, `${c.what}: ${c.why}`); };
const po = (ds: Dataset) => runPurchasing(ds).orders.find((o) => o.id === "PO-00001")!;

test("BUY-01 the price is the contract's, else the quantity's, else the source's; lots follow the supplier's minimum and pack", () => {
  const line = (ds: Dataset, qty: number) => { const d = order(ds, qty); return [d.receipts![0].qty, d.receipts![0].price]; };
  assert.deepEqual(line(shop(), 90), [90, 40]);
  assert.deepEqual(line(shop(), 100), [100, 38]);
  const contract = { contracts: [{ id: "K-1", supplier: "S", valid_from: "2026-01-01", valid_to: "2026-12-31", currency: "INR", lines: [{ product: "A", price: 36, target_qty: 100 }] }] };
  assert.deepEqual(line(shop(contract), 90), [90, 36]);
  // at least 20, in packs of 12: for 15 that is 24
  const packs = shop(); Object.assign(packs.purchasing_sources![0], { moq: 20, rounding_qty: 12 });
  const made = createOneOffPo(packs, "PA", 15, "2026-01-19", START);
  assert.equal(made.dataset!.receipts![0].qty, 24);
  assert.match(made.report.created[0].notes.join(" "), /24 instead of 15/);
  // the contract: 90 of its 100 are called off, 10 are left
  const k = runPurchasing(order(shop(contract), 90)).payables!.contracts[0];
  assert.deepEqual([k.lines[0].ordered, k.lines[0].left, k.ordered_value, k.status], [90, 10, 3240, "active"]);
});

test("BUY-02 nothing is ordered from a blocked supplier or outside a price's validity, and an order below the minimum says so", () => {
  const blocked = createOneOffPo(shop({}, { blocked: true, block_reason: "failed audit" }), "PA", 50, "2026-01-19", START);
  assert.equal(blocked.dataset, null);
  assert.match(blocked.report.skipped.PA, /Sunrise is blocked \(failed audit\)/);
  const old = shop(); old.purchasing_sources![0].valid_to = "2026-01-10";
  assert.match(createOneOffPo(old, "PA", 50, "2026-01-19", START).report.skipped.PA, /only until 2026-01-10/);
  assert.match(createOneOffPo(shop({}, { min_order_value: 3000 }), "PA", 50, "2026-01-19", START).report.created[0].notes.join(" "), /at least .*3,000.*2,000/);
});

test("BUY-03 an order above a limit is released level by level, by those who may, and by nobody twice", () => {
  // 2,000 is above the lead's 1,000 only; 200 x 38 = 7,600 is above the director's 5,000 too
  const levels = { purchasing: { release_levels: [{ name: "Lead", above: 1000, approvers: ["lead@x.in", "boss@x.in"] }, { name: "Director", above: 5000, approvers: ["boss@x.in"] }] } };
  const small = order(shop(levels));
  assert.deepEqual([po(small).status, po(small).levels_needed, po(small).next_level], ["awaiting approval", ["Lead"], "Lead"]);
  refused(small, "send", { po: "PO-00001" }, /not released/);
  refused(small, "receive", { po: "PO-00001" }, /not released/);
  refused(small, "approve", { po: "PO-00001", by: "me@x.in" }, /only by lead@x.in or boss@x.in/);
  const ready = must(small, "approve", { po: "PO-00001", by: "Lead@x.in" });
  assert.equal(po(ready).status, "to send");
  refused(ready, "approve", { po: "PO-00001", by: "boss@x.in" }, /released already/);
  const big = must(order(shop(levels), 200), "approve", { po: "PO-00001", by: "boss@x.in" });
  assert.deepEqual([po(big).approved, po(big).next_level], [false, "Director"]);
  refused(big, "approve", { po: "PO-00001", by: "boss@x.in" }, /needs someone else/);
  refused(big, "send_all", {}, /still waits for release/);
});

test("BUY-04 a sent order waits for its confirmation, and is chased after three days", () => {
  const sent = must(order(shop()), "send", { po: "PO-00001" });
  assert.equal(po(sent).status, "awaiting confirmation");
  refused(sent, "send", { po: "PO-00001" }, /was sent on 2026-01-05/);
  const on = (day: string) => runPurchasing({ ...sent, settings: { ...sent.settings, planning_start: day } } as Dataset).totals.confirmations_overdue;
  assert.deepEqual([on("2026-01-08"), on("2026-01-09")], [0, 1]);
  // 40 of 50, two days late: confirmed short and late
  const said = must(sent, "confirm", { po: "PO-00001", lines: [{ id: "PO-00001-10", qty: 40, date: "2026-01-21" } as never] });
  assert.deepEqual([po(said).status, po(said).lines[0].status, po(said).lines[0].days_late], ["confirmed", "confirmed short", 2]);
});

test("BUY-05 the supplier may deliver 5 % more; a line within 5 % of the order is done", () => {
  const ds = order(shop());   // 52 of 50 is 4 % more, 53 is 6 %; 48 is 4 % short, 47 is 6 %
  refused(ds, "receive", { po: "PO-00001", lines: [{ id: "PO-00001-10", qty: 53 } as never] }, /over-delivery tolerance of 5%/);
  assert.equal(receive(ds, 52).location_products![0].on_hand, 152);
  assert.equal(postActual(ds, { action: "receive", order: "PO-00001-10", qty: 53 }).report.ok, false, "the warehouse page keeps to it too");
  assert.equal(receive(ds, 48).receipts!.length, 0);
  assert.equal(receive(ds, 47).receipts![0].qty, 3);
});

test("BUY-06 an invoice is held against what was ordered and received", () => {
  const part = receive(order(shop()), 30), early = bill(part, 50), row = (ds: Dataset) => runPurchasing(ds).payables!.invoices[0];
  assert.deepEqual([row(early).status, row(early).net, row(early).tax, row(early).total], ["blocked", 2000, 200, 2200]);
  assert.match(row(early).blocks[0], /50 billed, 30 received/);
  refused(early, "pay_invoice", { po: "SI-00001", date: "2026-01-12" }, /blocked for payment/);
  const all = receive(early, 20, "2026-01-13");
  assert.equal(row(all).status, "to pay", "the other 20 came, so it can be paid");
  // 42 is exactly 5 % over 40 and passes; 43 is 7.5 % over
  const whole = receive(order(shop()), 50);
  assert.equal(row(bill(whole, 50, 42)).status, "to pay");
  const dear = bill(whole, 50, 43);
  assert.match(row(dear).blocks[0], /43.* is over the order's .*40/);
  const free = must(dear, "release_invoice", { po: "SI-00001", date: "2026-01-12", by: "me@x.in" });
  assert.equal(row(free).status, "released");
  refused(free, "release_invoice", { po: "SI-00001", date: "2026-01-12" }, /was released/);
  // a small total above is let through when the company says so: 3 x 50 = 150 is under 200
  assert.equal(row(bill({ ...whole, purchasing: { amount_tolerance: 200 } } as unknown as Dataset, 50, 43)).status, "to pay");
});

test("BUY-07 nothing is invented on an invoice, and none is entered twice", () => {
  const ds = receive(order(shop()), 50);
  assert.equal(bill(ds, 50).supplier_invoices![0].lines[0].price, 40, "the order's price when none is given");
  const waiting = must(ds, "enter_invoice", { po: "PO-00001", date: "2026-01-12" }).supplier_invoices![0];
  assert.deepEqual([waiting.lines[0].qty, waiting.reference, waiting.due_date, waiting.discount_date], [50, "", "2026-02-11", "2026-01-22"]);
  const named = bill(ds, 20, 40, "2026-01-12", { reference: "S/77" });
  refused(named, "enter_invoice", { reference: "s/77 ", lines: [{ id: "PO-00001-10", qty: 20 } as never] }, /entered already, as SI-00001/);
  refused(ds, "enter_invoice", { lines: [{ id: "NOPE", qty: 20 } as never] }, /not a purchase order line/);
  refused(ds, "enter_invoice", { lines: [{ id: "PO-00001-10", qty: 0 } as never] }, /more than 0/);
  refused(ds, "enter_invoice", { supplier: "T", lines: [{ id: "PO-00001-10", qty: 20 } as never] }, /ordered from Sunrise, not Tara/);
  const free = shop(); free.purchasing_sources![0].price = 0; free.purchasing_sources![0].price_scales = [];
  refused(receive(order(free), 50), "enter_invoice", { lines: [{ id: "PO-00001-10", qty: 50 } as never] }, /no price/);
});

test("BUY-08 paid in ten days 2 % stays with us; a payment can be taken back; the books follow", () => {
  const owed = bill(receive(order(shop()), 50), 50), row = (ds: Dataset) => runPurchasing(ds).payables!.invoices[0];
  // 2,200 less 2 % = 44: 2,156 leave the bank
  const paid = must(owed, "pay_invoice", { po: "SI-00001", date: "2026-01-22" });
  assert.deepEqual([row(paid).payments[0].amount, row(paid).payments[0].discount, row(paid).open, row(paid).status], [2156, 44, 0, "paid"]);
  near(account(paid, "1100"), -2156); near(account(paid, "5230"), -44); near(account(paid, "2100"), 0); near(account(paid, "1250"), 200); near(account(paid, "2110"), 0);
  booksAgree(paid);
  refused(paid, "pay_invoice", { po: "SI-00001", date: "2026-01-22" }, /paid already/);
  assert.equal(must(owed, "pay_invoice", { po: "SI-00001", date: "2026-01-23" }).supplier_invoices![0].payments![0].amount, 2200);
  const half = must(owed, "pay_invoice", { po: "SI-00001", date: "2026-01-22", amount: 1000 });
  assert.deepEqual([row(half).payments[0].discount, row(half).open], [0, 1200]);
  refused(half, "pay_invoice", { po: "SI-00001", date: "2026-01-22", amount: 1200.01 }, /1,200.00 open/);
  refused(paid, "cancel_invoice", { po: "SI-00001", date: "2026-01-23" }, /Reverse the payment first/);
  const back = must(paid, "reverse_invoice_payment", { po: "SI-00001", date: "2026-01-23", note: "bank refused it" });
  assert.equal(row(back).open, 2200);
  near(account(back, "1100"), 0); near(account(back, "5230"), 0); near(account(back, "2100"), -2200);
  booksAgree(back);
  const gone = must(back, "cancel_invoice", { po: "SI-00001", date: "2026-01-23" });
  assert.deepEqual([row(gone).status, runPurchasing(gone).payables!.to_invoice[0].value], ["cancelled", 2000]);
  near(account(gone, "2110"), -2000);
});

test("BUY-09 ten sent back for credit: 440 come off what we owe, and the order counts 40", () => {
  const ds = bill(receive(order(shop()), 50), 50);
  refused(ds, "return_goods", { lines: [{ id: "PO-00001-10", qty: 10 } as never], note: "dented" }, /has 0 of Tin blocked/);
  refused(ds, "return_goods", { lines: [{ id: "PO-00001-10", qty: 51 } as never], stock_type: "unrestricted" }, /50 were received/);
  const back = must(ds, "return_goods", { date: "2026-01-14", lines: [{ id: "PO-00001-10", qty: 10 } as never], stock_type: "unrestricted", note: "dented" }), v = runPurchasing(back);
  assert.deepEqual([back.location_products![0].on_hand, v.payables!.returns[0].status, v.payables!.to_invoice[0].qty, v.orders[0].lines[0].received], [140, "to credit", -10, 40]);
  near(account(back, "2110"), 400); booksAgree(back);
  const credited = must(back, "enter_invoice", { return_id: "RS-00001", date: "2026-01-15" }), w = runPurchasing(credited);
  assert.deepEqual([w.payables!.invoices[1].total, w.payables!.invoices[1].status, w.payables!.payables[0].open, w.payables!.returns[0].status, w.payables!.to_invoice.length], [440, "credit open", 1760, "credited", 0]);
  near(account(credited, "2110"), 0); near(account(credited, "2100"), -1760); near(account(credited, "1450"), 0); booksAgree(credited);
  refused(credited, "enter_invoice", { return_id: "RS-00001" }, /credited with CM-00001 already/);
  refused(credited, "cancel_invoice", { po: "SI-00001", date: "2026-01-16" }, /CM-00001 corrects SI-00001/);
  // the return itself can be undone until it is credited
  const move = back.movements!.at(-1)!.id, undone = postActual(back, { action: "reverse", movement: move, date: "2026-01-15" });
  assert.ok(undone.report.ok, undone.report.message);
  assert.deepEqual([undone.dataset!.location_products![0].on_hand, runPurchasing(undone.dataset!).orders[0].lines[0].received, runPurchasing(undone.dataset!).payables!.returns.length], [150, 50, 0]);
  booksAgree(undone.dataset!);
  assert.equal(postActual(credited, { action: "reverse", movement: move }).report.ok, false);
});

test("BUY-10 ten sent back for replacement: the order is open for ten again and nothing more is owed", () => {
  const back = must(bill(receive(order(shop()), 50), 50), "return_goods", { date: "2026-01-14", replace: true, stock_type: "unrestricted", note: "wrong size", lines: [{ id: "PO-00001-10", qty: 10 } as never] }), line = po(back).lines[0];
  assert.deepEqual([line.ordered, line.received, line.open, line.closed], [50, 40, 10, false]);
  assert.equal(runPurchasing(back).payables!.to_invoice.length, 0);
  booksAgree(back);   // the ten are owed to us until they come
  assert.equal(runPurchasing(back).payables!.invoices[0].status, "to pay", "50 billed: 40 here and 10 on their way again");
  const again = receive(back, 10, "2026-01-20");
  assert.deepEqual([runPurchasing(again).payables!.returns[0].status, again.location_products![0].on_hand, again.receipts!.length], ["replaced", 150, 0]);
});

test("BUY-11 the stock account is the value of the stock: bought dearer, sold at the average, invoiced dearer still", () => {
  // 100 at 40 and 50 at 46 are 6,300 for 150: 42 each. 30 sold cost 1,260. The invoice asks 49, 3 more for each of 50 = 150,
  // and 120 are still there, so all of it goes on the stock: 6,300 - 1,260 + 150 = 5,190
  const ds = shop(); ds.purchasing_sources![0].price = 46;
  let d = receive(order(ds), 50, "2026-01-12");
  d = { ...d, movements: [...d.movements!, { id: "M9", date: "2026-01-13", type: "sale", location: "P", product: "A", qty: 30, reference: "SO1" }], location_products: [{ location: "P", product: "A", on_hand: 120, unit_cost: 40 }] } as unknown as Dataset;
  near(account(d, "5100"), 1260);
  d = bill(d, 50, 49, "2026-01-14");
  near(account(d, "1400"), 5190); near(runValuationEngine(d).total_value, 5190); near(account(d, "2110"), 0); booksAgree(d);
  // at a standard price stock stays at 40: 120 x 40 = 4,800; the 6 and the 3 more on 50 are a price difference of 450
  const s = { ...d, execution: { price_control: "standard" } } as unknown as Dataset;
  near(account(s, "1400"), 4800); near(account(s, "5220"), 450); near(account(s, "5100"), 1200); booksAgree(s);
});

test("BUY-12 an order can be changed until the goods and the money say otherwise", () => {
  const ds = must(order(shop({ purchasing: { approval_limit: 2500 } })), "send", { po: "PO-00001" }), line = (l: object) => ({ po: "PO-00001", lines: [{ id: "PO-00001-10", ...l } as never] });
  const more = must(ds, "change", line({ qty: 70 }));   // 70 x 40 = 2,800 is above 2,500
  assert.deepEqual([po(more).status, po(more).lines[0].ordered], ["awaiting approval", 70]);
  const some = receive(ds, 30);
  refused(some, "change", line({ qty: 20 }), /30 are received already/);
  refused(some, "change", line({ price: 39 }), /subsequent debit or credit/);
  const done = must(some, "change", line({ qty: 30 }));
  assert.deepEqual([done.receipts!.length, done.closed_orders![0].ordered_qty, done.closed_orders![0].delivered_qty], [0, 30, 30]);
  refused(some, "cancel", { po: "PO-00001" }, /partly received/);
  refused(ds, "change", line({ qty: 50 }), /Nothing would change/);
  const gone = must(ds, "cancel", { po: "PO-00001" });
  assert.deepEqual([gone.receipts!.length, gone.purchase_orders!.length, gone.cancelled_purchase_orders!.length], [0, 0, 1]);
  assert.equal(order(gone).purchase_orders![0].id, "PO-00002", "a cancelled order's number is not used again");
});

test("BUY-13 orders under a scheduling agreement become its deliveries", () => {
  const ds = must(shop(), "create_agreement", { supplier: "S", location: "P", product: "A", valid_to: "2026-06-30", qty: 60 });
  refused(ds, "create_agreement", { supplier: "S", location: "P", product: "A", valid_to: "2026-06-30" }, /SA-00001 holds for this already/);
  const first = createOneOffPo(ds, "PA", 50, "2026-01-19", START), second = createOneOffPo(first.dataset!, "PA", 20, "2026-02-02", START);
  assert.deepEqual(second.dataset!.receipts!.map((r) => r.id), ["SA-00001-10", "SA-00001-20"]);
  assert.match(second.report.created[0].notes.join(" "), /70 are called off, more than the 60 agreed/);
});

test("BUY-14 a dearer price agreed later: 2 on each of 50 is 100, with tax 110", () => {
  const ds = must(bill(receive(order(shop()), 50), 50), "enter_invoice", { kind: "subsequent_debit", date: "2026-01-20", lines: [{ id: "PO-00001-10", price: 2 } as never] }), v = runPurchasing(ds).payables!;
  assert.deepEqual([v.invoices[1].id, v.invoices[1].total, v.invoices[1].status, v.to_invoice.length, v.open_value], ["SD-00001", 110, "to pay", 0, 2310]);
  near(account(ds, "1400"), 100 * 40 + 50 * 42); booksAgree(ds);
  // credited 12 of 50: at what was invoiced in the end, 42
  assert.equal(must(ds, "enter_invoice", { kind: "credit_memo", date: "2026-01-21", lines: [{ id: "PO-00001-10", qty: 12 } as never] }).supplier_invoices![2].lines[0].price, 42);
});

test("BUY-15 an order in euros is shown in euros and counted in rupees at 90", () => {
  const ds = shop(); Object.assign(ds.purchasing_sources![1], { currency: "EUR", price: 5 });
  const v = runPurchasing(order(ds, 10, "PT"));
  assert.deepEqual([v.orders[0].currency, v.orders[0].value, v.orders[0].open_value, v.totals.open_value], ["EUR", 50, 50, 4500]);
  const got = receive(order(ds, 10, "PT"), 10);
  near(account(got, "2110"), -4500);
  Object.assign(ds.purchasing_sources![1], { currency: "XYZ" });
  refused(receive(order(ds, 10, "PT"), 10), "enter_invoice", { lines: [{ id: "PO-00001-10", qty: 10 } as never] }, /no exchange rate for XYZ/);
});

test("BUY-16 how late a supplier really is: 0, 2 and 4 days are 2 on average, give or take 2", () => {
  const closed = [0, 2, 4].map((n, i) => ({ kind: "purchase", id: `OLD-${i}`, po: "OLD", location: "P", product: "A", counterparty: "S", ordered_qty: 10, delivered_qty: i === 2 ? 9 : 10, due_date: "2025-12-01", last_delivery: `2025-12-0${1 + n}`, closed_on: `2025-12-0${1 + n}`, cancelled: false }));
  const v = runPurchasing(shop({ closed_orders: closed })).vendors.find((x) => x.supplier === "S")!;
  assert.deepEqual(v.info_records[0].measured, { lines: 3, mean_days_late: 2, std_days: 2, basis: "source" });
  assert.deepEqual([v.on_time, v.in_full, v.avg_days_late], [0.333, 0.667, 2]);
  const mine = runPurchasing(receive(order(shop()), 50, "2026-01-19")).vendors.find((x) => x.supplier === "S")!;
  assert.deepEqual([mine.closed_lines, mine.on_time], [1, 1], "an order received here counts for its supplier");
});

test("BUY-17 rejected in inspection and sent back is owed to nobody: no production cost, a credit is expected", () => {
  let d = receive(order(shop()), 50);
  const lot = createQmLot(d, { location: "P", product: "A", qty: 50, origin: "purchase_receipt", order_ref: "PO-00001-10" } as never);
  assert.ok(lot.ok, lot.message);
  d = recordQmDecision(lot.dataset, { lot_id: lot.lot!.id, pass_qty: 38, return_qty: 12, date: "2026-01-13" } as never).dataset;
  const v = runPurchasing(d).payables!;
  assert.deepEqual([v.returns[0].qty, v.returns[0].status, v.to_invoice[0].qty], [12, "to credit", 38]);
  near(account(d, "1450"), 0); near(account(d, "2110"), -38 * 40); booksAgree(d);
});

test("BUY-18 what the plan wants bought is ordered at the plan's date, and the plan then wants no more", () => {
  const ds = shop({ location_products: [{ location: "P", product: "A", on_hand: 0 }], demand: [{ id: "D1", kind: "sales_order", location: "P", product: "A", qty: 60, date: "2026-01-26" }] }), want = runPurchasing(ds).requisitions;
  assert.deepEqual([want.length, want[0].qty, want[0].value, want[0].choices.map((c) => c.supplier)], [1, 60, 2400, ["S", "T"]]);
  const made = createPurchaseOrders(ds, [{ requisition_id: want[0].id }], START);
  assert.deepEqual([made.dataset!.receipts![0].due_date, made.report.lines[want[0].id]], [want[0].due_date, "PO-00001-10"]);
  assert.equal(runPlan(made.dataset!).orders.filter((o) => o.kind === "buy").length, 0);
  assert.match(createPurchaseOrders(ds, [{ requisition_id: "GONE" }], START).report.skipped.GONE, /not in the current plan/);
});

// Sunrise asks 5 euros for A from here on, and a euro is worth 90 rupees when the goods come in, 92 on the invoice's day.
const euros = (rate: number, ds = shop()) => { Object.assign(ds.purchasing_sources![0], { currency: "EUR", price: 5, price_scales: [] }); ds.settings.fx_rates = { EUR: rate }; return ds; };
const euro = (ds: Dataset, rate: number): Dataset => ({ ...ds, settings: { ...ds.settings, fx_rates: { EUR: rate } } });

test("BUY-19 a foreign invoice is booked at its own day's rate, and a later rate moves nothing in the books", () => {
  // 50 A at 5 EUR came in at 90: 50 x 5 x 90 = 22,500, on top of 100 at 40 = 4,000. Not billed yet, so owed as that.
  const got = receive(order(euros(90)), 50);
  near(account(got, "1400"), 26500); near(account(got, "2110"), -22500);
  const later = euro(got, 92);
  near(account(later, "2110"), -22500); booksAgree(later);
  // Billed at 92: 250 EUR = 23,000, so the goods cost 500 more. Tax 10 % = 25 EUR = 2,300. Owed 275 EUR x 92 = 25,300.
  const billed = bill(later, 50, undefined, "2026-01-13"), books = (ds: Dataset) => ["1400", "1250", "2110", "2100", "1100", "5250"].map((a) => account(ds, a));
  assert.deepEqual(books(billed), [27000, 2300, 0, -25300, 0, 0]);
  assert.deepEqual([runPurchasing(billed).payables!.open_value, runPurchasing(billed).payables!.invoices[0].fx_rate], [25300, 92]);
  // The euro goes to 100: what is booked stays booked.
  const moved = euro(billed, 100);
  assert.deepEqual(books(moved), [27000, 2300, 0, -25300, 0, 0]);
  assert.equal(runPurchasing(moved).payables!.open_value, 25300);
  booksAgree(moved);
});

test("BUY-20 what the rate does between the invoice and the payment is an exchange loss or gain", () => {
  const billed = bill(euro(receive(order(euros(90)), 50), 92), 50, undefined, "2026-01-13"), id = billed.supplier_invoices![0].id;
  // Paid on 30 January at 95, after the discount ran out: 275 x 95 = 26,125 leave the bank for a debt of 25,300. Loss 825.
  const paid = must(euro(billed, 95), "pay_invoice", { po: id, date: "2026-01-30" });
  assert.deepEqual([account(paid, "1100"), account(paid, "2100"), account(paid, "5250")], [-26125, 0, 825]);
  booksAgree(euro(paid, 120));
  // Paid on 20 January at 94, 2 % off: 269.50 EUR x 94 = 25,333. The 5.50 EUR kept back were owed at 92: 506. Loss 269.50 x 2 = 539.
  const early = must(billed, "pay_invoice", { po: id, date: "2026-01-20", fx_rate: 94 });
  assert.deepEqual([account(early, "1100"), account(early, "2100"), account(early, "5230"), account(early, "5250")], [-25333, 0, -506, 539]);
  // The bank took 91: 275 x 1 less than owed, a gain. The payment taken back takes the gain back, at that same rate.
  const gain = must(billed, "pay_invoice", { po: id, date: "2026-01-30", fx_rate: 91 });
  assert.equal(account(gain, "5250"), -275);
  const undone = must(euro(gain, 97), "reverse_invoice_payment", { po: id, date: "2026-02-02", note: "wrong account" });
  assert.deepEqual([account(undone, "1100"), account(undone, "2100"), account(undone, "5250")], [0, -25300, 0]);
});

test("BUY-21 deliveries at two rates stay owed at their own; a rate must be known, and our own currency has none", () => {
  // 30 A in at 90 and billed at 90: 13,500 cleared. 20 more in at 100: 20 x 5 x 100 = 10,000 wait for a bill.
  let ds = bill(receive(order(euros(90)), 30), 30, undefined, "2026-01-13");
  ds = receive(euro(ds, 100), 20, "2026-01-14");
  near(account(ds, "2110"), -10000); booksAgree(ds);
  // Billed at 100 it clears to nothing.
  near(account(bill(ds, 20, undefined, "2026-01-15"), "2110"), 0);
  const unknown = receive(order(euros(90)), 50); unknown.settings.fx_rates = {};
  refused(unknown, "enter_invoice", { date: "2026-01-13", lines: [{ id: "PO-00001-10", qty: 50 } as never] }, /no exchange rate for EUR/);
  assert.equal(bill(unknown, 50, undefined, "2026-01-13", { fx_rate: 92 }).supplier_invoices![0].fx_rate, 92);
  refused(receive(order(euros(90)), 50), "enter_invoice", { date: "2026-01-13", fx_rate: 0, lines: [{ id: "PO-00001-10", qty: 50 } as never] }, /more than 0/);
  refused(receive(order(shop()), 50), "enter_invoice", { date: "2026-01-13", fx_rate: 2, lines: [{ id: "PO-00001-10", qty: 50 } as never] }, /own currency/);
});

test("BUY-22 an order that grows after its release goes back to be released", () => {
  // The limit is 1,00,000. 150 tins at 800 are 1,20,000: over it, released. 3,000 tins at 800 are 24,00,000: nobody released that.
  const dear = shop({ purchasing: { approval_limit: 100000 } }); dear.purchasing_sources![0] = { ...dear.purchasing_sources![0], price: 800, price_scales: [] };
  const change = (l: object) => ({ po: "PO-00001", lines: [{ id: "PO-00001-10", ...l } as never] });
  const ready = must(order(dear, 150), "approve", { po: "PO-00001", by: "boss@x.in" });
  assert.equal(ready.purchase_orders![0].approvals![0].value, 120000);
  const grown = act(ready, "change", change({ qty: 3000 }));
  assert.match(grown.report.message, /24,00,000.* has to be released again/);
  assert.equal(po(grown.dataset!).status, "awaiting approval");
  refused(grown.dataset!, "send", { po: "PO-00001" }, /not released/);
  // a dearer price counts the same: 150 at 900 are 1,35,000
  assert.equal(po(must(ready, "change", change({ price: 900 }))).status, "awaiting approval");
  // a smaller order, back up to what was released, and a later date all stay released
  const less = must(ready, "change", change({ qty: 130 }));
  assert.equal(po(less).status, "to send");
  assert.equal(po(must(less, "change", change({ qty: 150, date: "2026-01-26" }))).status, "to send");
  // released before the value was kept: it still counts, until the order grows
  const old = structuredClone(ready); delete old.purchase_orders![0].approvals![0].value;
  assert.equal(po(must(old, "change", change({ date: "2026-01-26" }))).status, "to send");
  assert.equal(po(must(old, "change", change({ qty: 151 }))).status, "awaiting approval");
});

// 20 controllers at 20.15 dollars (euros here), as an importer buys them.
const chips = (rate: number, qty = 20) => { const ds = euros(rate); Object.assign(ds.purchasing_sources![0], { price: 20.15 }); return order(ds, qty); };

test("BUY-28 an order raised after it was sent: what was sent before still comes in, and the page says to tell the supplier", () => {
  // The limit is 1,00,000. 150 tins at 800 are 1,20,000: released and sent. 200 are 1,60,000: nobody released the 50 more.
  const dear = shop({ purchasing: { approval_limit: 100000 } }, { over_delivery_tolerance: 0 }); dear.purchasing_sources![0] = { ...dear.purchasing_sources![0], price: 800, price_scales: [] };
  const line = "PO-00001-10", sent = must(must(order(dear, 150), "approve", { po: "PO-00001", by: "boss@x.in" }), "send", { po: "PO-00001", date: "2026-01-06" });
  const supplier = sent.purchase_orders![0].supplier, raise = act(sent, "change", { po: "PO-00001", lines: [{ id: line, qty: 200 } as never] }), grown = raise.dataset!;
  assert.match(raise.report.message, /released again.*as sent on 2026-01-06.*Tell them/);
  assert.equal(po(grown).status, "awaiting approval");
  assert.match(po(grown).attention.join(), /PO-00001-10 150, now 200.*tell them about the change/);
  // the 150 on the road come in, in two lots, and not one more
  const some = receive(grown, 100), all = receive(some, 50);
  assert.deepEqual([some.receipts![0].qty, all.receipts![0].qty], [100, 50]);
  assert.throws(() => receive(some, 51), /150 were released and sent on 2026-01-06, and 151 would be received/);
  // raised once more, they still have the first one; the supplier's link shows that order, not the one nobody released
  const twice = must(grown, "change", { po: "PO-00001", lines: [{ id: line, qty: 220 } as never] });
  assert.deepEqual(buildPortalView(twice, supplier).lines.map((l) => [l.order, l.ordered, l.open]), [[line, 150, 150]]);
  assert.match(generateUblOrderXml(twice, "PO-00001", supplier), />150<\/cbc:Quantity>/);
  refused(twice, "confirm", { po: "PO-00001", lines: [{ id: line, qty: 200 } as never] }, /150 ordered when it was sent/);
  const said = must(twice, "confirm", { po: "PO-00001", lines: [{ id: line, qty: 150 } as never] });
  // released: to send, and what they said about the old order no longer counts
  const again = must(said, "approve", { po: "PO-00001", by: "boss@x.in" });
  assert.deepEqual([po(again).status, again.receipts![0].confirmed_qty], ["to send", null]);
  assert.match(po(again).attention.join(), /tell the supplier about the change: they have the order as sent on 2026-01-06 \(PO-00001-10 150, now 220\)/);
  const told = must(again, "send", { po: "PO-00001", date: "2026-01-07" });
  assert.deepEqual([buildPortalView(told, supplier).lines[0].ordered, receive(told, 220).receipts!.length, /change/.test(po(told).attention.join())], [220, 0, false]);
  // an order that was never sent still waits for its release
  const never = must(must(order(dear, 150), "approve", { po: "PO-00001", by: "boss@x.in" }), "change", { po: "PO-00001", lines: [{ id: line, qty: 200 } as never] });
  assert.throws(() => receive(never, 10), /not released yet/);
});

test("BUY-23 an invoice dated before the goods came is matched with them, whatever the rate does after", () => {
  // In on the 11th at 84; the invoice is dated the 5th, at 86: 20 x 20.15 x 86 = 34,658. The goods cost what was billed, and nothing waits for a bill.
  const got = receive(chips(84), 20, "2026-01-11"), billed = bill(got, 20, undefined, "2026-01-05", { fx_rate: 86 });
  for (const rate of [84, 90, 70]) {
    const later = euro(billed, rate);
    near(account(later, "2110"), 0); near(account(later, "1400"), 100 * 40 + 34658); near(account(later, "5250"), 0); booksAgree(later);
  }
  // Billed for all 20 when 12 are here (at 84): 8 are on their way, billed at 86. They come at 95 and take that bill's rate: 0 left.
  const some = bill(receive(chips(84), 12), 20, undefined, "2026-01-13", { fx_rate: 86 });
  near(account(some, "2110"), 8 * 20.15 * 86);
  const all = receive(euro(some, 95), 8, "2026-01-14");
  near(account(all, "2110"), 0); near(account(all, "1400"), 100 * 40 + 34658); booksAgree(all);
});

test("BUY-24 a credit memo at a new rate is an exchange gain, and the goods that were kept cost what they did", () => {
  // 20 at 84 are 33,852, billed at 84. 10 go back: 16,926. Credited at 95: 10 x 20.15 x 95 = 19,142.50, a gain of 2,216.50.
  // The shop's 100 older A at 40 would mix into the average, so there are none here.
  const empty = chips(84); Object.assign(empty.location_products![0], { on_hand: 0 });
  const billed = bill(receive(empty, 20), 20, undefined, "2026-01-12", { fx_rate: 84 });
  near(account(billed, "1400"), 33852);
  for (const rate of [84, 95]) {   // the rate on the day they go back has no part in it
    const back = must(euro(billed, rate), "return_goods", { date: "2026-01-14", lines: [{ id: "PO-00001-10", qty: 10 } as never], stock_type: "unrestricted", note: "dented" });
    near(account(back, "1400"), 16926); near(account(back, "2110"), 16926); near(account(back, "5220"), 0);
    const credited = must(back, "enter_invoice", { return_id: "RS-00001", date: "2026-01-15", fx_rate: 95 });
    near(account(credited, "1400"), 16926); near(account(credited, "5250"), -2216.5); near(account(credited, "2110"), 0); near(account(credited, "5220"), 0); booksAgree(credited);
  }
  // Replaced instead of credited: ten come again when the dollar is at 95. They are the ten that were paid for: 33,852 again, and nothing is owed.
  const swap = must(billed, "return_goods", { date: "2026-01-14", replace: true, lines: [{ id: "PO-00001-10", qty: 10 } as never], stock_type: "unrestricted", note: "dented" });
  near(account(swap, "2110"), 16926); booksAgree(swap);   // ten paid for and not here
  const again = receive(euro(swap, 95), 10, "2026-01-20");
  near(account(again, "1400"), 33852); near(account(again, "2110"), 0); booksAgree(again);
});

test("BUY-25 goods received stay in cash by week until they are paid for", () => {
  // 10 castings at 650: 6,500 go out while they are ordered, received, billed, and billed.
  const ds = shop({}, { tax_rate: 0 }); Object.assign(ds.purchasing_sources![0], { price: 650, price_scales: [] });
  const out = (d: Dataset) => { const c = runFinance(d).cash!; return c.payments - c.receipts; };   // nothing is sold: what comes in is a supplier's credit
  const ordered = order(ds, 10), got = receive(ordered, 10), billed = bill(got, 10);
  assert.deepEqual([ordered, receive(ordered, 4), got, billed].map(out), [6500, 6500, 6500, 6500]);
  // Billed before they came, they are not counted twice.
  near(out(bill(receive(ordered, 4), 10)), 6500);
  const back = must(billed, "return_goods", { date: "2026-01-14", lines: [{ id: "PO-00001-10", qty: 3 } as never], stock_type: "unrestricted", note: "cracked" });
  // Only the 7 that were kept are paid for: 4,550.
  near(out(back), 4550); near(out(must(back, "enter_invoice", { return_id: "RS-00001", date: "2026-01-15" })), 4550);
});

test("BUY-26 whatever comes, goes back and is billed in any order and at any rate, what is billed in full leaves nothing owed for goods", () => {
  // 150 random orders of 40 at 5 euros. In the end every unit that stayed is billed and every one that went back is credited, so "received,
  // not invoiced" is 0, and the stock is never worth less than 0. Under a standard price the stock is always the 100 and what stayed at 40.
  for (let seed = 1; seed <= 150; seed++) {
    const { int } = dice(seed), day = (n: number) => `2026-01-${String(6 + n).padStart(2, "0")}`, standard = seed % 3 === 0;
    let ds = order(euros(90, shop({}, { under_delivery_tolerance: 0 })), 40), n = 0, here = 0, billed = 0;
    if (standard) ds = { ...ds, execution: { price_control: "standard" } } as unknown as Dataset;
    const line = (qty: number) => [{ id: "PO-00001-10", qty } as never], rate = () => ({ fx_rate: int(70, 110), rate_checked: true });
    const step = (kind: number) => {
      ds = euro(ds, int(70, 110));
      const date = day(n++);
      if (kind === 0 && here < 40) { const q = int(1, 40 - here); ds = receive(ds, q, date); here += q; }
      else if (kind === 1 && billed < 40) { const q = int(1, 40 - billed); ds = must(ds, "enter_invoice", { date: day(int(0, n)), lines: line(q), ...rate() }); billed += q; }
      else if (kind === 2) {   // the last receipt never happened
        const undone = new Set((ds.movements ?? []).map((m) => /^Reversal of (.+)$/.exec(m.note ?? "")?.[1])), m = (ds.movements ?? []).filter((x) => x.type === "receipt" && !undone.has(x.id)).pop();
        if (m) { const r = postActual(ds, { action: "reverse", movement: m.id, date }); if (r.report.ok) { ds = r.dataset!; here -= m.qty; } }
      }
      const checks = buildAccountingView(ds).checks.filter((c) => !c.ok);
      assert.deepEqual(checks.map((c) => `${c.what}: ${c.why}`), [], `seed ${seed}, step ${n}`);
    };
    for (let i = 0; i < 8; i++) step(int(0, 2));
    if (here < 40) { ds = receive(ds, 40 - here, day(n++)); here = 40; }
    if (billed < 40) { ds = must(ds, "enter_invoice", { date: day(n++), lines: line(40 - billed), ...rate() }); billed = 40; }
    near(account(ds, "2110"), 0);
    const back = int(1, 40);
    ds = must(euro(ds, int(70, 110)), "return_goods", { date: day(n++), lines: line(back), stock_type: "unrestricted", note: "dented" });
    ds = must(ds, "enter_invoice", { return_id: ds.supplier_returns![0].id, date: day(n++), ...rate() });
    assert.ok(Math.abs(account(ds, "2110")) <= 0.02, `seed ${seed}: ${account(ds, "2110")} left`);
    if (standard) near(account(ds, "1400"), (140 - back) * 40);
    booksAgree(ds);
  }
});

test("BUY-27 a rate far from the one known is asked about before a bill or a payment is booked at it", () => {
  // The dollar (euro here) stands at 95.10 and 9510 is typed: a hundred times too much. 118 is 24% more, which a currency can move.
  const got = receive(order(euros(95.1), 40), 40), typed = (fx_rate: number, more = {}) => ({ date: "2026-01-11", fx_rate, ...more });
  const enter = (r: object) => purchasingAction(got, { action: "enter_invoice", lines: [{ id: "PO-00001-10", qty: 40, price: 5 } as never], ...r } as never);
  for (const slip of [9510, 951, 9.51, 59.1]) { const r = enter(typed(slip)); assert.deepEqual([r.report.ok, r.dataset], [false, null]); assert.match(r.report.message, /far from the 95\.1 .*decimal point/); }
  for (const r of [typed(118), typed(9510, { rate_checked: true })]) assert.ok(enter(r).report.ok);
  const billed = must(got, "enter_invoice", { ...typed(95.1), lines: [{ id: "PO-00001-10", qty: 40, price: 5 } as never] }), id = billed.supplier_invoices![0].id;
  refused(billed, "pay_invoice", { po: id, ...typed(9510) }, /far from the 95\.1/);
  // 40 x 5 = 200 and 10% tax = 220, paid without the discount at 96 instead of 95.10: 198 more, an exchange loss.
  near(account(must(billed, "pay_invoice", { po: id, ...typed(96, { date: "2026-02-05" }) }), "5250"), 198);
  // The rate in the settings is a year old, the invoice has the new one: paying near the invoice's is no question. And with no rate known there is nothing to ask.
  assert.ok(purchasingAction(euro(billed, 60), { action: "pay_invoice", po: id, ...typed(96) } as never).report.ok);
  const none = structuredClone(got); none.settings.fx_rates = {};
  assert.ok(purchasingAction(none, { action: "enter_invoice", lines: [{ id: "PO-00001-10", qty: 40, price: 5 } as never], ...typed(95) } as never).report.ok);
});

test("BUY-29 more than was ordered is sent back or kept with a reason, and then stock, invoice and accounts agree on it", () => {
  // 20 ordered at 40, 28 on the lorry, no tolerance agreed. Without a word about the 8 extra nothing is posted. Taken in with a
  // reason: stock 100 + 28 = 128, owed for goods 28 x 40 = 1,120. The supplier bills 28 and is not blocked: 0 owed for goods after it.
  const ds = order(shop({}, { over_delivery_tolerance: null }), 20), lines = (qty: number, over_reason?: string) => [{ id: "PO-00001-10", qty, over_reason } as never], on = (d: Dataset) => d.location_products![0].on_hand;
  refused(ds, "receive", { po: "PO-00001", lines: lines(28) }, /28 of 20 ordered.*other 8 back/);
  assert.equal(on(receive(ds, 20)), 120, "the 20 ordered come in, the 8 go back with the driver");
  const got = must(ds, "receive", { po: "PO-00001", date: "2026-01-12", lines: lines(28, "Kept for February") });
  assert.equal(on(got), 128);
  assert.match(got.movements!.at(-1)!.note!, /8 more than ordered: Kept for February/);
  near(account(got, "2110"), -1120);
  booksAgree(got);
  const line = (d: Dataset) => { const l = po(d).lines[0]; return [l.ordered, l.received]; };
  assert.deepEqual(line(got), [20, 28]);
  const billed = bill(got, 28, 40);
  assert.equal(billed.supplier_invoices![0].blocked ?? false, false);
  assert.deepEqual(runPurchasing(billed).payables!.invoices[0].blocks ?? [], []);
  near(account(billed, "2110"), 0);
  booksAgree(billed);
  // The 8 extra go back: 20 of the 20 ordered stay. Undone, 28 are here again.
  const back = must(got, "return_goods", { lines: lines(8), stock_type: "unrestricted", note: "too many" });
  assert.deepEqual(line(back), [20, 20]);
  booksAgree(back);
  const undone = (d: Dataset, type: string) => { const r = postActual(d, { action: "reverse", movement: d.movements!.filter((m) => m.type === type).at(-1)!.id, date: "2026-01-13" }); assert.ok(r.report.ok, r.report.message); return r.dataset!; };
  assert.deepEqual(line(undone(back, "return")), [20, 28]);
  // The receipt never happened: 20 are still to come, not 28.
  const again = undone(got, "receipt");
  assert.deepEqual([line(again), again.receipts![0].qty, on(again)], [[20, 0], 20, 100]);
  booksAgree(again);
  // In two loads, 10 and 18. The 10 undone: 18 are here and 2 to come.
  const two = undone({ ...must(must(ds, "receive", { po: "PO-00001", lines: lines(18) }), "receive", { po: "PO-00001", lines: lines(10, "Kept") }) }, "receipt");
  assert.deepEqual([line(two), two.receipts![0].qty], [[20, 18], 2]);
  booksAgree(two);
});

test("BUY-30 an order closed before with only 20 of its 28 counted agrees with its books again", () => {
  // As the app wrote it until now: 28 in the journal, 20 on the closed line. 28 x 40 = 1,120 are owed and can be billed.
  const ds = structuredClone(must(order(shop({}, { over_delivery_tolerance: 1 }), 20), "receive", { po: "PO-00001", date: "2026-01-12", lines: [{ id: "PO-00001-10", qty: 28 } as never] }));
  ds.closed_orders![0].delivered_qty = 20;
  booksAgree(ds);
  near(account(bill(ds, 28, 40), "2110"), 0);
  booksAgree(bill(ds, 28, 40));
});

test("BUY-31 extra goods don't take an order over a limit it was not released for", () => {
  // Orders above 1,000 need a release. 20 x 40 = 800 needed none; 28 x 40 = 1,120 does.
  const ds = order(shop({ purchasing: { approval_limit: 1000 } }, { over_delivery_tolerance: null }), 20), take = (qty: number) => ({ po: "PO-00001", lines: [{ id: "PO-00001-10", qty, over_reason: "Kept" } as never] });
  refused(ds, "receive", take(28), /over the limit of 1000/);
  assert.equal(must(ds, "receive", take(25)).location_products![0].on_hand, 125);   // 1,000 is not above it
});

test("BUY-32 with more or less than ordered coming, going back, undone and billed in any order, the books agree at every step", () => {
  // 150 random orders of 40. Whatever happens, the line says as many are here as the shelf does (it began with 100), and once
  // all of them are billed nothing is owed for goods.
  for (let seed = 1; seed <= 150; seed++) {
    const { int } = dice(seed), line = (qty: number) => [{ id: "PO-00001-10", qty, over_reason: "Kept" } as never];
    let ds = order(shop({}, { over_delivery_tolerance: null, under_delivery_tolerance: 0 }), 40), n = 0;
    const here = () => ds.location_products![0].on_hand - 100, billed = () => (ds.supplier_invoices ?? []).reduce((a, i) => a + i.lines.reduce((b, l) => b + (i.kind === "credit_memo" ? -l.qty : l.qty), 0), 0);
    const step = (kind: number) => {
      const date = `2026-01-${String(6 + n++).padStart(2, "0")}`;
      if (kind === 0 && ds.receipts!.length) ds = must(ds, "receive", { po: "PO-00001", date, lines: line(int(1, 45)) });
      else if (kind === 1 && here() > billed()) ds = must(ds, "enter_invoice", { date, lines: line(int(1, here() - billed())) });
      else if (kind === 2 && here() > 0) ds = must(ds, "return_goods", { date, lines: line(int(1, here())), stock_type: "unrestricted", note: "dented" });
      else if (kind === 3) {
        const undone = new Set((ds.movements ?? []).map((m) => /^Reversal of (.+)$/.exec(m.note ?? "")?.[1])), all = (ds.movements ?? []).filter((m) => (m.type === "receipt" || m.type === "return") && !undone.has(m.id));
        const r = all.length ? postActual(ds, { action: "reverse", movement: all[int(0, all.length - 1)].id, date }) : null;
        if (r?.report.ok) ds = r.dataset!;
      }
      const wrong = buildAccountingView(ds).checks.filter((c) => !c.ok);
      assert.deepEqual(wrong.map((c) => `${c.what}: ${c.why}`), [], `seed ${seed}, step ${n}`);
      const l = po(ds)?.lines[0];
      if (l) assert.ok(Math.abs(l.received - here()) < 1e-6 && l.open >= -1e-6 && (l.closed || Math.abs(l.ordered - l.received - l.open) < 1e-6), `seed ${seed}, step ${n}: ${JSON.stringify([l.ordered, l.received, l.open, here()])}`);
    };
    for (let i = 0; i < 9; i++) step(int(0, 3));
    if (here() > billed()) ds = must(ds, "enter_invoice", { date: "2026-01-20", lines: line(here() - billed()) });
    if (here() === billed()) near(account(ds, "2110"), 0);
  }
});

test("BUY-33 what comes in while a higher price waits to be released comes in at the price the supplier has", () => {
  // 20 tins at 100 = 2,000 are sent; above 2,000 an order is released. Raised to 130 (2,600) it waits. The 20 that come now were
  // ordered at 100: 2,000 in stock beside the 100 x 40 = 4,000, and a bill at 130 is not what was agreed, one at 100 is.
  const first = order(shop({ purchasing: { approval_limit: 2000 } }), 20), agreed = must(first, "change", { po: "PO-00001", lines: [{ id: "PO-00001-10", price: 100 } as never] });
  const sent = must(agreed, "send", { po: "PO-00001" }), raised = must(sent, "change", { po: "PO-00001", lines: [{ id: "PO-00001-10", price: 130 } as never] });
  assert.equal(po(raised).status, "awaiting approval");
  const here = receive(raised, 20);
  near(account(here, "1400"), 6000); near(account(here, "2110"), -2000); booksAgree(here);
  const blocks = (price: number) => { const x = bill(here, 20, price); booksAgree(x); return invoiceBlocks(x, x.supplier_invoices![0]).length; };
  assert.deepEqual([blocks(100), blocks(130) > 0], [0, true]);
  // released, the new price is agreed
  const released = must(raised, "approve", { po: "PO-00001", by: "Lead" });
  near(account(receive(released, 20), "1400"), 6600);
});
test("BUY-33 random orders: received and owed at the price last released to the supplier", () => {
  let waiting = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const { int, chance } = dice(seed), id = { po: "PO-00001" }, head = (d: Dataset) => d.purchase_orders!.find((o) => o.id === "PO-00001")!;
    const change = (d: Dataset, price: number) => must(d, "change", { ...id, lines: [{ id: "PO-00001-10", price } as never] }), release = (d: Dataset) => (head(d).approved ? d : must(d, "approve", { ...id, by: "Lead" }));
    let price = 40 + int(1, 80), ds = must(release(change(order(shop({ purchasing: { approval_limit: 3000 } }, { under_delivery_tolerance: 0 }), 40), price)), "send", id);
    for (let i = 0; i < int(1, 3); i++) {
      const next = price + int(1, 60);
      ds = change(ds, next);
      if (chance(0.3)) ds = release(ds);
      if (head(ds).approved) { price = next; if (!head(ds).sent_on) ds = must(ds, "send", id); } else { waiting += 1; break; }
    }
    const first = int(1, 40), here = first < 40 ? receive(receive(ds, first), 40 - first) : receive(ds, 40);
    near(account(here, "1400"), 4000 + 40 * price); near(account(here, "2110"), -40 * price); booksAgree(here);
  }
  assert.ok(waiting > 20, `${waiting} waiting`);
});
