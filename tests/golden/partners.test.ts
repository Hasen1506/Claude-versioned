// Job work, goods shipped by the supplier, and sales between companies of one group, worked by hand.
// P makes FG from 2 RM each (RM costs 10) and JOB does the outside step at 40 a unit. Today is Monday 4 January 2027.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runFinance } from "../../server/engine/analytics.ts";
import { purchasingAction, toInvoice } from "../../server/engine/buying.ts";
import { buildAccountingView } from "../../server/engine/commercial.ts";
import { runPlan, validateDataset } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { executeIntercompanyAction as group, runIntercompanyEngine } from "../../server/engine/intercompany.ts";
import { lotsAt } from "../../server/engine/stocklots.ts";
import { getOutsideParts, outsideAction as act, outsideView } from "../../server/engine/outside.ts";
import { exposureOf, salesAction, toBill } from "../../server/engine/selling.ts";
import { base, buy, lp } from "./fixtures.ts";

const D = "2027-01-04", places = (o: any = {}) => [{ id: "P", type: "plant", tax_id: "27AAACA1111A1Z5", ...o }, { id: "DC", type: "dc" }, { id: "SUP", type: "supplier" }, { id: "JOB", type: "supplier", name: "Job shop", tax_id: "27BBBCB2222B1Z8" }, { id: "C", type: "customer" }];
const run = (o: any = {}, rec: any = {}) => base({
  locations: places(), products: [{ id: "FG", type: "FG", price: 100, base_uom: "PCS" }, { id: "RM", type: "RM", price: 10, base_uom: "KG", tax_rate: 0.18, hsn_code: "7208" }],
  location_products: [lp(), lp({ product: "RM", on_hand: 500, standard_cost: 10 })], purchasing_sources: [buy({ product: "RM", id: "PR" })],
  production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 2 }], operations: [{ seq: 10, subcontract: { supplier: "JOB", workdays: 5, cost_per_unit: 40 } }] }],
  receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 100, due_date: "2027-01-18", source: "MK", ...rec }], ...o,
});
const stock = (ds: any, product = "RM", location = "P") => ds.location_products.find((x: any) => x.product === product && x.location === location).on_hand;
const job = (ds: any, asOf?: string) => outsideView(ds, asOf).job_work, there = (ds: any, i = 0) => job(ds).challans[i].lines.map((l) => l.at_job_worker);
const send = (ds: any, o: any = {}) => act(ds, "send_parts", { production_order: "WO-1", ...o }).dataset as any;
const back = (ds: any, qty: number, o: any = {}) => act(ds, "back_processed", { id: "JW-00001", qty, ...o }).dataset as any;
const buys = (ds: any) => { const p = runPlan(ds); assert.ok(p.ok, JSON.stringify(p.issues)); return p.orders.filter((o) => o.kind === "buy").map((o) => `${o.product} ${o.qty}`); };
const balance = (ds: any, account: string) => Math.round(buildAccountingView(ds).balances.filter((t) => t.account === account).reduce((s, t) => s + t.debit - t.credit, 0) * 100) / 100;

test("JOB-01 the parts of a run go to the job worker of its routing, out of stock and once only", () => {
  // 100 FG need 200 RM: 500 - 200 = 300 left. Worth 200 x 10 = 2,000. A year from 4 January 2027 is 4 January 2028.
  const ds = run();
  assert.deepEqual(getOutsideParts(ds, "WO-1"), [{ product: "RM", qty: 200, location: "P" }]);
  const sent = send(ds), c = job(sent).challans[0];
  assert.equal(stock(sent), 300);
  assert.deepEqual([c.id, c.job_worker, c.charge, c.value_sent, c.value_out, c.due, c.status], ["JW-00001", "JOB", 40, 2000, 2000, "2028-01-04", "at job worker"]);
  assert.throws(() => send(sent), /nothing more/);
  // With 200 in stock and all of them sent, the run needs no more. Without a challan it would have bought nothing either.
  assert.deepEqual(buys(send(run({ location_products: [lp(), lp({ product: "RM", on_hand: 200, standard_cost: 10 })] }))), []);
});

test("JOB-02 goods back use up the parts there, not the stock here", () => {
  // 60 FG take 120 of the 200 RM. 80 stay there for the 40 still to make.
  const ds = back(send(run()), 60);
  assert.deepEqual([stock(ds), stock(ds, "FG"), ds.receipts[0].qty, there(ds)[0]], [300, 60, 40, 80]);
  // The other 40 take the other 80: the run is done and the challan closes.
  const all = back(ds, 40);
  assert.deepEqual([stock(all), stock(all, "FG"), all.receipts.length, job(all).challans[0].status], [300, 100, 0, "closed"]);
  assert.throws(() => back(ds, 41), /40 left to make/);
});

test("JOB-03 what they took beyond what was sent comes out of stock, or is refused when it isn't there", () => {
  // Only 100 RM went out, and 60 FG need 120: the other 20 are taken from the 400 still here.
  const ds = back(send(run(), { parts: [{ product: "RM", qty: 100 }] }), 60);
  assert.deepEqual([stock(ds), there(ds)[0]], [380, 0]);
  const bare = send(run({ location_products: [lp(), lp({ product: "RM", on_hand: 100, standard_cost: 10 })] }), { parts: [{ product: "RM", qty: 100 }] });
  assert.throws(() => back(bare, 60), /RM/);
});

test("JOB-04 the parts really used can be entered, down to what is there", () => {
  // 60 FG took 130 instead of 120: 70 left.
  const ds = back(send(run()), 60, { used: { RM: 130 } });
  assert.deepEqual([stock(ds), there(ds)[0]], [300, 70]);
  assert.throws(() => back(send(run()), 60, { used: { RM: 201 } }), /has 200 of RM left/);
});

test("JOB-05 parts back unused are in stock again and the run needs them again", () => {
  // 200 out, 50 back: 350 here, 150 there, and 100 FG still need the 50.
  const ds = act(send(run()), "back_unused", { id: "JW-00001", product: "RM", qty: 50 }).dataset as any;
  assert.deepEqual([stock(ds), there(ds)[0]], [350, 150]);
  assert.deepEqual(getOutsideParts(ds, "WO-1"), [{ product: "RM", qty: 50, location: "P" }]);
  // Made from exactly 200: 50 are back, and the run still has them to use, so nothing is bought.
  const none = act(send(run({ location_products: [lp(), lp({ product: "RM", on_hand: 200, standard_cost: 10 })] })), "back_unused", { id: "JW-00001", product: "RM", qty: 50 }).dataset;
  assert.deepEqual(buys(none), []);
});

test("JOB-06 parts lost there are written off, and the plan buys them again", () => {
  // 200 in stock, all sent, 30 lost: the run needs 30 more, and there are none.
  const sent = send(run({ location_products: [lp(), lp({ product: "RM", on_hand: 200, standard_cost: 10 })] })), ds = act(sent, "write_off", { id: "JW-00001", product: "RM", qty: 30 }).dataset as any;
  assert.deepEqual([stock(ds), there(ds)[0], buys(ds)[0]], [0, 170, "RM 30"]);
});

test("JOB-07 a cancelled challan puts everything back; once something came back it can't be cancelled", () => {
  const ds = act(send(run()), "cancel_challan", { id: "JW-00001" }).dataset as any;
  assert.deepEqual([stock(ds), job(ds).challans[0].status, getOutsideParts(ds, "WO-1")[0].qty], [500, "cancelled", 200]);
  assert.equal(balance(ds, "1450"), 0);
  assert.throws(() => act(back(send(run()), 60), "cancel_challan", { id: "JW-00001" }), /came back/);
});

test("JOB-08 parts keep their batch on the way out and back", () => {
  // First to expire goes first: 120 of A and 80 of B. The last issue comes back first, so 50 unused are B: 120 of B here.
  const ds = send(run({ location_products: [lp(), lp({ product: "RM", on_hand: 270, standard_cost: 10 })], batches: [{ id: "A", product: "RM", made_on: "2026-12-01", expires_on: "2027-06-01" }, { id: "B", product: "RM", made_on: "2026-12-01", expires_on: "2027-09-01" }],
    movements: [["A", 120], ["B", 150]].map(([batch, qty], i) => ({ id: `GM-${i}`, date: "2027-01-02", type: "opening", location: "P", product: "RM", qty, batch })) }));
  const held = (d: any) => Object.fromEntries(lotsAt(d, "P", "RM").filter((b: any) => b.qty > 0).map((b: any) => [b.batch, b.qty]));
  assert.deepEqual(held(ds), { B: 70 });
  assert.deepEqual(held(act(ds, "back_unused", { id: "JW-00001", product: "RM", qty: 50 }).dataset), { B: 120 });
});

test("JOB-09 the journal can't undo half of it", () => {
  const sent = send(run()), issue = sent.movements[0].id, r = postActual(sent, { action: "reverse", movement: issue } as any);
  assert.equal(r.report.ok, false);
  assert.match(r.report.message, /JW-00001/);
  const plain = postActual(sent, { action: "receive", order: "WO-1", qty: 60 } as any);   // would have taken 120 RM a second time
  assert.equal(plain.report.ok, false);
  assert.match(plain.report.message, /Outside work/);
  // Taking the last receipt back leaves the parts at the job worker again.
  const all = back(sent, 100), receipt = all.movements.find((m: any) => m.type === "receipt").id, undone = postActual(all, { action: "reverse", movement: receipt } as any).dataset as any;
  assert.deepEqual([there(undone)[0], job(undone).challans[0].status, stock(undone, "FG")], [200, "at job worker", 0]);
});

test("JOB-10 past the limit the parts count as supplied, with tax; the return for the half-year lists both ways", () => {
  // 80 RM left at 10 = 800, at 18% = 144. Sent 4 January, so the return is the one for October to March.
  const ds = back(send(run()), 60, { reference: "THEIR-7", date: "2027-01-10" }), v = job(ds);
  assert.deepEqual([v.period_start, v.period_end], ["2026-10-01", "2027-03-31"]);
  assert.deepEqual(v.itc04.map((r) => [r.table, r.product, r.qty, r.value, r.uqc, r.hsn, r.job_worker_state, r.their_challan]), [["4", "RM", 200, 2000, "KGS", "7208", "27-Maharashtra", ""], ["5A", "FG", 60, null, "PCS", "", "27-Maharashtra", "THEIR-7"]]);
  assert.equal(job(ds, "2028-01-04").deemed.length, 0);   // the last day of the year
  const late = job(ds, "2028-01-05");
  assert.deepEqual([late.deemed[0].qty, late.deemed[0].value, late.deemed_tax, late.challans[0].status], [80, 800, 144, "overdue"]);
  // The data check says the same, and says nothing about parts that are used up.
  const at = (d: any) => validateDataset({ ...d, settings: { ...d.settings, planning_start: "2028-01-05" } }).issues.filter((i: any) => i.code === "JOBWORK_DUE").length;
  assert.deepEqual([at(ds), at(back(ds, 40, { date: "2027-01-10" }))], [1, 0]);
});

test("JOB-11 the job charge is owed when the goods are back, and their invoice is matched with it", () => {
  // 60 FG at 40 = 2,400 on top of the run and owed. Their invoice for 60 clears it.
  const ds = back(send(run()), 60);
  assert.equal(-balance(ds, "2110"), 2400);
  assert.deepEqual(toInvoice(ds).map((w) => [w.order, w.supplier, w.qty, w.price, w.value]), [["JW-00001", "JOB", 60, 40, 2400]]);
  const billed = purchasingAction(ds, { action: "enter_invoice", supplier: "JOB", reference: "J-1", lines: [{ id: "JW-00001", qty: 60, price: 40 }] } as any);
  assert.ok(billed.report.ok, billed.report.message);
  assert.deepEqual([balance(billed.dataset, "2110"), toInvoice(billed.dataset as any).length], [0, 0]);
  // They bill 70 for the 60 that came back: blocked.
  const over = purchasingAction(ds, { action: "enter_invoice", supplier: "JOB", reference: "J-2", lines: [{ id: "JW-00001", qty: 70, price: 40 }] } as any);
  assert.ok(over.dataset === null || (over.dataset as any).supplier_invoices[0].blocks.length > 0);
  for (const d of [ds, billed.dataset]) for (const c of buildAccountingView(d as any).checks) assert.ok(c.ok, `${c.name}: ${JSON.stringify(c)}`);
});

const drop = (o: any = {}) => base({ locations: places(), purchasing_sources: [buy({ price: 60 })], ...o });
const take = (ds: any, o: any = {}) => act(ds, "order", { customer: "C", product: "FG", supplier: "SUP", qty: 10, wanted: "2027-01-20", ...o }).dataset as any;
const sentOff = (ds: any, qty: number, o: any = {}) => act(ds, "dispatch", { id: "TP-00001", qty, ...o }).dataset as any;
const row = (ds: any) => outsideView(ds).drop_ship.orders[0];

test("SHIP-01 an order takes the customer's price and the supplier's, and planning never sees it", () => {
  // Sold at 100, bought at 60: 10 x 40 = 400 margin.
  const ds = take(drop());
  assert.deepEqual([row(ds).price, row(ds).cost, row(ds).margin, row(ds).status], [100, 60, 400, "to send"]);
  assert.equal(runPlan(ds).orders.length, 0);
  assert.throws(() => take(drop({ purchasing_sources: [] })), /no agreed price/);
  assert.throws(() => take(drop({ products: [{ id: "FG", type: "FG" }] })), /no selling price/);
  assert.throws(() => take(drop({ customers: [{ customer: "C", credit_limit: 999 }] })), /credit limit/);
  assert.throws(() => take(drop({ customers: [{ customer: "C", blocked: true }] })), /blocked/);
});

test("SHIP-02 it is dispatched after it was sent, up to what was ordered", () => {
  const ds = take(drop());
  assert.throws(() => sentOff(ds, 4), /not sent/);
  const sent = act(ds, "send_order", { id: "TP-00001" }).dataset, part = sentOff(sent, 4);
  assert.deepEqual([row(part).shipped, row(part).status], [4, "partly dispatched"]);
  assert.throws(() => sentOff(part, 7), /6 left/);
  assert.throws(() => act(part, "cancel_order", { id: "TP-00001" }), /dispatched already/);
  // 5 more and that is all: closed one short, 9 x 40 = 360 margin.
  const short = sentOff(part, 5, { final: true });
  assert.deepEqual([row(short).status, row(short).margin, outsideView(short).drop_ship.open_value], ["dispatched", 360, 0]);
  assert.throws(() => sentOff(short, 1), /in full/);
});

test("SHIP-03 each dispatch is billed to the customer once, owed to the supplier, and in the books", () => {
  // 4 dispatched: 400 to bill, 4 x 60 = 240 cost of sales and owed. 6 to come at 100: open orders 600. All with 18% tax.
  const ds = sentOff(act(take(drop({ sales: { tax_rate: 0.18 } })), "send_order", { id: "TP-00001" }).dataset, 4);
  assert.deepEqual(toBill(ds).map((b) => [b.order, b.customer, b.qty, b.price]), [["TP-00001", "C", 4, 100]]);
  const e = exposureOf(ds, "C");
  assert.deepEqual([e.orders, e.billable], [708, 472]);
  assert.deepEqual([balance(ds, "5100"), -balance(ds, "2110")], [240, 240]);
  const billed = salesAction(ds, { action: "create_invoices" } as any).dataset as any;
  assert.equal(billed.invoices[0].lines[0].qty, 4);
  assert.deepEqual([toBill(billed).length, row(billed).billed, exposureOf(billed, "C").receivable], [0, 4, 472]);
  const paid = purchasingAction(billed, { action: "enter_invoice", supplier: "SUP", reference: "S-1", lines: [{ id: "TP-00001", qty: 4, price: 60 }] } as any);
  assert.ok(paid.report.ok, paid.report.message);
  assert.deepEqual([balance(paid.dataset, "2110"), row(paid.dataset).supplier_invoiced], [0, 4]);
  for (const c of buildAccountingView(paid.dataset as any).checks) assert.ok(c.ok, `${c.name}: ${JSON.stringify(c)}`);
});

test("SHIP-04 a dispatch entered by mistake is taken back: the order is open for it again and the books are as before", () => {
  // 4 left on the 4th and 3 on the 5th: 7 x 60 = 420 owed, 700 to bill. The 4 never left: 3 x 60 = 180 owed, 300 to bill, 7 to come.
  const sent = act(take(drop()), "send_order", { id: "TP-00001" }).dataset, two = sentOff(sentOff(sent, 4), 3, { date: "2027-01-05" });
  const undo = (ds: any, o: any = {}) => act(ds, "reverse_dispatch", { id: "TP-00001", dispatch_number: 1, date: "2027-01-06", note: "loaded for someone else", ...o }).dataset as any;
  assert.deepEqual([balance(two, "2110"), balance(two, "5100")], [-420, 420]);
  const back = undo(two);
  assert.deepEqual([balance(back, "2110"), balance(back, "5100"), row(back).shipped, row(back).status, outsideView(back).drop_ship.open_value], [-180, 180, 3, "partly dispatched", 700]);
  assert.deepEqual(toBill(back).map((b) => [b.qty, b.movements]), [[3, ["TP-00001#2"]]]);
  for (const c of buildAccountingView(back).checks) assert.ok(c.ok, `${c.what}: ${c.why}`);
  // The day it was entered keeps its entry, and the day it was taken back carries the opposite one.
  const days = buildAccountingView(back).vouchers.filter((v) => v.document === "TP-00001#1").map((v) => [v.date, v.lines.find((l) => l.account === "5100")!.debit - v.lines.find((l) => l.account === "5100")!.credit]);
  assert.deepEqual(days, [["2027-01-04", 240], ["2027-01-06", -240]]);
  assert.throws(() => undo(back), /Say which dispatch of TP-00001 to reverse: 2/);
  assert.throws(() => undo(two, { note: " " }), /Say why/);
  assert.throws(() => undo(two, { date: "2027-01-03" }), /can't be earlier/);
  // The 7 to come can be dispatched again; with every dispatch taken back the order can be cancelled.
  assert.equal(row(sentOff(back, 7, { date: "2027-01-07" })).status, "dispatched");
  assert.equal(row(act(undo(sentOff(sent, 4)), "cancel_order", { id: "TP-00001" }).dataset).status, "cancelled");
});

test("SHIP-05 a dispatch that is billed, by us or to us, is not taken back before the bill is", () => {
  const sent = act(take(drop()), "send_order", { id: "TP-00001" }).dataset, ds = sentOff(sent, 4), undo = (d: any) => act(d, "reverse_dispatch", { id: "TP-00001", note: "never left", date: "2027-01-06" });
  const billed = salesAction(ds, { action: "create_invoices" } as any).dataset as any;
  assert.throws(() => undo(billed), new RegExp(`${billed.invoices[0].id} bills this dispatch`));
  const owed = purchasingAction(ds, { action: "enter_invoice", supplier: "SUP", reference: "S-1", lines: [{ id: "TP-00001", qty: 4, price: 60 }] } as any).dataset;
  assert.throws(() => undo(owed), /has invoiced 4 on TP-00001/);
});

test("SHIP-06 a dispatch bought in euros is owed at the rate of the day it left", () => {
  // 4 x 60 EUR at 90 = 21,600, also after the euro went to 100.
  const ds = drop({ purchasing_sources: [buy({ price: 60, currency: "EUR" })] }); ds.settings.fx_rates = { EUR: 90 };
  const gone = sentOff(act(take(ds), "send_order", { id: "TP-00001" }).dataset, 4), later = { ...gone, settings: { ...gone.settings, fx_rates: { EUR: 100 } } };
  assert.equal(balance(later, "2110"), -21600);
  for (const c of buildAccountingView(later).checks) assert.ok(c.ok, `${c.what}: ${c.why}`);
});

test("SHIP-07 a dispatch taken back is to come again, also when a later one had filled the order", () => {
  // 10 ordered, 4 and then 6 dispatched: all of it. The 4 never left: 4 to come, and 4 more fill the order again.
  const sent = act(take(drop()), "send_order", { id: "TP-00001" }).dataset, undo = (d: any, n: number) => act(d, "reverse_dispatch", { id: "TP-00001", dispatch_number: n, note: "never left", date: "2027-01-06" }).dataset as any;
  const back = undo(sentOff(sentOff(sent, 4), 6), 1);
  assert.deepEqual([row(back).shipped, row(back).status, outsideView(back).drop_ship.open_value], [6, "partly dispatched", 400]);
  assert.throws(() => sentOff(back, 5, { date: "2027-01-07" }), /4 left/);
  assert.equal(row(sentOff(back, 4, { date: "2027-01-07" })).status, "dispatched");
  // Called the last one with 1 short: 4 + 5. The 4 taken back are to come again, the 1 given up is not. Without the 5, all of the rest is.
  const short = sentOff(sentOff(sent, 4), 5, { final: true });
  assert.deepEqual([outsideView(undo(short, 1)).drop_ship.open_value, outsideView(undo(short, 2)).drop_ship.open_value], [400, 600]);
  // Kept by an earlier version, which wrote no number down for what was given up: the same.
  for (const s of short.third_party_orders[0].shipments) delete s.short;
  assert.equal(outsideView(undo(short, 1)).drop_ship.open_value, 400);
});

test("SHIP-08 the supplier's invoice is matched with the dispatch it bills, so one entered by mistake leaves nothing behind", () => {
  // At $310.50: 4 dispatched at 85, 5 more by mistake at 100, the invoice for the 4 at 90. The 5 are taken back: 4 are dispatched and 4 billed.
  const ds = drop({ purchasing_sources: [buy({ price: 310.5, currency: "USD" })] }), at = (d: any, rate: number) => ({ ...d, settings: { ...d.settings, fx_rates: { USD: rate } } });
  const sent = act(take(at(ds, 85), { cost: 310.5 }), "send_order", { id: "TP-00001" }).dataset;
  const bill = (d: any) => { const r = purchasingAction(d, { action: "enter_invoice", supplier: "SUP", reference: "S-1", date: "2027-01-06", fx_rate: 90, lines: [{ id: "TP-00001", qty: 4 }] } as any); assert.ok(r.report.ok, r.report.message); return r.dataset as any; };
  const undo = (d: any, n: number) => act(d, "reverse_dispatch", { id: "TP-00001", dispatch_number: n, note: "not ours", date: "2027-01-07" }).dataset as any;
  const right = undo(bill(sentOff(at(sentOff(sent, 4), 100), 5, { date: "2027-01-05" })), 2);
  // The 4 cost 4 x 310.50 x 85 = 105,570 and were billed at 90: 6,210 more.
  assert.deepEqual([balance(right, "2110"), balance(right, "5100"), balance(right, "5220")], [0, 105570, 6210]);
  // Entered the other way round, and with the quantities 4 by mistake and then 3 and 1, the bill finds what is left at the end.
  const wrongFirst = undo(bill(sentOff(at(sentOff(at(sent, 100), 5), 85), 4, { date: "2027-01-05" })), 1);
  assert.deepEqual([balance(wrongFirst, "2110"), balance(wrongFirst, "5100"), balance(wrongFirst, "5220")], [0, 105570, 6210]);
  const split = undo(bill(sentOff(sentOff(at(sentOff(at(sent, 100), 4), 85), 3, { date: "2027-01-05" }), 1, { date: "2027-01-05" })), 1);
  assert.deepEqual([balance(split, "2110"), balance(split, "5100") + balance(split, "5220")], [0, 4 * 310.5 * 90]);
  for (const d of [right, wrongFirst, split]) for (const c of buildAccountingView(d).checks) assert.ok(c.ok, `${c.what}: ${c.why}`);
});

test("SHIP-09 what a supplier sends straight to the customer stays in cash by week, before and after it goes", () => {
  // 10 at 60 to the supplier, at 100 from the customer: 600 out and 1,000 in, whether 0, 4 or 10 have gone, and once the 4 are billed.
  const sent = act(take(drop()), "send_order", { id: "TP-00001" }).dataset, four = sentOff(sent, 4), cash = (d: any) => { const c = runFinance({ ...d, settings: { ...d.settings, horizon_days: 182 } }).cash!; return [c.payments, c.receipts]; };
  const billed = purchasingAction(four, { action: "enter_invoice", supplier: "SUP", reference: "S-1", lines: [{ id: "TP-00001", qty: 4, price: 60 }] } as any).dataset;
  assert.deepEqual([sent, four, sentOff(four, 6), billed].map(cash), Array(4).fill([600, 1000]));
});

// Two companies: P (Maharashtra) belongs to this one, DC (Gujarat) to WEST. FG costs 500 and moves at cost plus 25%: 625.
const two = (o: any = {}, moves: any[] = []) => base({
  locations: [{ id: "P", type: "plant", tax_id: "27AAACA1111A1Z5" }, { id: "DC", type: "dc", entity: "WEST" }, { id: "C", type: "customer" }], entities: [{ id: "WEST", name: "West Ltd", tax_id: "24AAACB2222B1Z8" }],
  products: [{ id: "FG", type: "FG", price: 1000, tax_rate: 0.18, standard_cost: 500 }], location_products: [lp({ on_hand: 50, standard_cost: 500 }), lp({ location: "DC", on_hand: 0, standard_cost: 500 })],
  transfer_prices: [{ id: "T1", seller: "", buyer: "WEST", product: "FG", method: "cost_plus", markup: 0.25 }],
  receipts: [{ id: "TR-1", kind: "transfer", location: "DC", product: "FG", qty: 80, due_date: "2027-01-18", source: "P" }],
  movements: [{ id: "OUT", date: D, type: "transfer_out", location: "P", product: "FG", qty: 50, reference: "TR-1" }, ...moves], ...o,
});

test("GROUP-01 a sale to another company of the group is billed on its own numbers with the right tax", () => {
  // 50 at 625 = 31,250; another state, so IGST at 18% = 5,625. Of 80 ordered, 30 are still to ship: 18,750.
  const ds = two(), v = runIntercompanyEngine(ds);
  assert.deepEqual([v.due, v.due_value, v.orders[0].to_ship, v.orders[0].value], [1, 31250, 30, 18750]);
  const billed = group(ds, "bill", {}), i = runIntercompanyEngine(billed.dataset).invoices[0];
  assert.deepEqual([i.id, i.net, i.igst, i.cgst, i.total, i.place_of_supply, i.seller_gstin, i.buyer_gstin], ["IC/0001", 31250, 5625, 0, 36875, "24-Gujarat", "27AAACA1111A1Z5", "24AAACB2222B1Z8"]);
  assert.throws(() => group(billed.dataset, "bill", {}), /Nothing is due/);
  assert.doesNotMatch(billed.message, /No GST rate/);
  const bare = two(); bare.products.forEach((p: any) => { delete p.tax_rate; }); delete bare.sales;
  assert.match(group(bare, "bill", {}).message, /No GST rate is set for .*no tax was added/);
  // Its own prefix when the company that ships has one.
  const other = two({ locations: [{ id: "P", type: "plant", entity: "EAST" }, { id: "DC", type: "dc", entity: "WEST" }], entities: [{ id: "EAST", name: "East", invoice_prefix: "E27-" }, { id: "WEST", name: "West" }], transfer_prices: [] });
  assert.equal(group(other, "bill", {}).invoices[0], "E27-0001");
});

test("GROUP-02 paid in parts, never too much; a paid one can't be cancelled", () => {
  const ds = group(two(), "bill", {}).dataset, part = group(ds, "pay", { id: "IC/0001", amount: 6875 }).dataset, owes = (d: any) => runIntercompanyEngine(d).entities.map((e) => [e.id, e.receivable, e.payable]);
  assert.deepEqual(owes(part), [["", 30000, 0], ["WEST", 0, 30000]]);
  assert.throws(() => group(part, "pay", { id: "IC/0001", amount: 30001 }), /only .*30,000/);
  assert.throws(() => group(part, "cancel", { id: "IC/0001" }), /paid/);
  assert.deepEqual(owes(group(part, "pay", { id: "IC/0001" }).dataset), [["", 0, 0], ["WEST", 0, 0]]);
});

test("GROUP-03 a shipment taken back is credited at the price it was billed at", () => {
  const ds = group(two(), "bill", {}).dataset, undone = postActual(ds, { action: "reverse", movement: "OUT" } as any).dataset as any;
  const raised = { ...undone, transfer_prices: [{ ...undone.transfer_prices[0], markup: 0.5 }] }, v = runIntercompanyEngine(raised);
  assert.deepEqual([v.due, v.due_value, v.consolidation.margin, v.consolidation.transit_entities], [1, -31250, 0, 0]);
  const credit = group(raised, "bill", {}), after = runIntercompanyEngine(credit.dataset);
  assert.deepEqual([after.invoices[0].kind, after.invoices[0].net, after.due], ["credit_note", 31250, 0]);
  assert.deepEqual(after.entities.map((e) => [e.receivable, e.payable]), [[0, 0], [0, 0]]);
  assert.throws(() => group(credit.dataset, "cancel", { id: "IC/0001" }), /credits shipments/);
});

test("GROUP-04 profit counts for the group only on what was sold on", () => {
  // 50 cross with 125 profit each: 6,250. 20 are sold to a customer: 2,500 is earned and 3,750 sits in the 30 left.
  // Cost of sales is 20 x 625 = 12,500 in the companies' books and 20 x 500 = 10,000 in the group's: the same 2,500.
  const ds = two({ location_products: [lp({ on_hand: 0, standard_cost: 500 }), lp({ location: "DC", on_hand: 30, standard_cost: 500 })] }, [{ id: "IN", date: "2027-01-04", type: "receipt", location: "DC", product: "FG", qty: 50, reference: "TR-1" }, { id: "SOLD", date: "2027-01-04", type: "sale", location: "DC", product: "FG", qty: 20, reference: "SO-1" }]);
  const c = runIntercompanyEngine(ds).consolidation;
  assert.deepEqual([c.sales, c.cost, c.margin, c.unrealised, c.realised], [31250, 25000, 6250, 3750, 2500]);
  assert.deepEqual([c.stock_entities, c.stock_group, c.cost_of_sales_entities, c.cost_of_sales_group], [18750, 15000, 12500, 10000]);
});

test("GROUP-04b a wrong bill that was cancelled is no profit of the group", () => {
  // The same 50, bought at 500 and billed at 600 by mistake before they cross and 20 of them are sold. The bill is cancelled: all of it is as above, 12,500 less 10,000 sold on.
  const day = { date: "2027-01-04" }, step = (ds: any, r: object) => { const x = postActual(ds, { ...day, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset as any; };
  const ds0 = two({ location_products: [lp({ on_hand: 0, standard_cost: 500 }), lp({ location: "DC", on_hand: 0, standard_cost: 500 })], purchasing_sources: [buy({ price: 500 })], movements: [], demand: [{ id: "SO-1", kind: "sales_order", location: "DC", product: "FG", qty: 20, date: "2027-01-04" }],
    receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 50, due_date: "2027-01-04", price: 500 }, { id: "TR-1", kind: "transfer", location: "DC", product: "FG", qty: 50, due_date: "2027-01-18", source: "P" }] });
  const billed = purchasingAction(step(ds0, { action: "receive", order: "PO1", qty: 50 }), { action: "enter_invoice", ...day, tax: 0, lines: [{ id: "PO1", qty: 50, price: 600 }] } as never).dataset as any;
  const sold = step(step(step(billed, { action: "ship", order: "TR-1", qty: 50 }), { action: "receive", order: "TR-1", qty: 50 }), { action: "deliver", order: "SO-1", qty: 20, ship_from: "DC" });
  const c = runIntercompanyEngine(purchasingAction(sold, { action: "cancel_invoice", po: "SI-00001", ...day } as never).dataset as any).consolidation;
  assert.deepEqual([c.sales, c.cost, c.margin, c.unrealised, c.realised], [31250, 25000, 6250, 3750, 2500]);
  assert.deepEqual([c.stock_entities, c.stock_group, c.cost_of_sales_entities, c.cost_of_sales_group], [18750, 15000, 12500, 10000]);
});

test("GROUP-05 selling price less a margin, and a closed transfer keeps its shipment", () => {
  // It sells for 1,000 less 30% = 700.
  const minus = two({ transfer_prices: [{ id: "T1", seller: "", buyer: "WEST", product: "FG", method: "resale_minus", markup: 0.3 }] });
  assert.equal(runIntercompanyEngine(minus).shipments[0].price, 700);
  const done = two({ receipts: [], closed_orders: [{ kind: "transfer", id: "TR-1", location: "DC", product: "FG", counterparty: "P", ordered_qty: 50, delivered_qty: 50, due_date: D, closed_on: D }] });
  assert.equal(runIntercompanyEngine(done).due, 1);
});

test("GROUP-06 two GST registrations of one company bill each other at cost, with nothing to pay", () => {
  // The plant works under the company's own number (27), the warehouse has its own (24): 50 x 500 = 25,000 and no profit.
  const ds = two({ settings: { company_tax_id: "27AAACA1111A1Z5" }, entities: [], transfer_prices: [], locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc", tax_id: "24AAACA1111A1Z1" }] }), v = runIntercompanyEngine(ds);
  assert.deepEqual([v.shipments[0].crossing, v.shipments[0].price, v.consolidation.margin], ["registration", 500, 0]);
  const billed = group(ds, "bill", {}).dataset;
  assert.equal(runIntercompanyEngine(billed).entities[0].receivable, 0);
  assert.throws(() => group(billed, "pay", { id: "IC/0001" }), /nothing to pay/);
});
