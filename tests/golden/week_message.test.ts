// The Monday message: every figure in it worked out by hand here, and the words around them. The plan starts on Mon 4 Jan 2027.
import test from "node:test";
import assert from "node:assert/strict";
import { runActuals } from "../../server/engine/journal.ts";
import { runPromise, runPurchasing, runSales } from "../../server/engine/planning.ts";
import { weekBrief } from "../../server/engine/weekBrief.ts";
import { addDays, runPlan } from "../../server/engine/core.ts";
import { forMail, mailLink, weekMessage, whatsappLink } from "../../scp/web/src/lib/weekMessage.ts";
import { T, base, buy, dem, lp } from "./fixtures.ts";

const brief = (ds: any) => weekBrief(ds, { plan: runPlan(ds), buying: runPurchasing(ds), sales: runSales(ds), promise: runPromise(ds, "entry"), actuals: runActuals(ds) });
const names = { locations: [{ id: "P", type: "plant", name: "Pune" }, { id: "SUP", type: "supplier", name: "Ravi Metals" }, { id: "C", type: "customer", name: "Kumar" }], products: [{ id: "FG", type: "FG", price: 100, name: "Pump" }] };
const co = (o: any = {}) => base({ ...names, purchasing_sources: [buy()], location_products: [lp()], ...o });
const weeks = (...q: number[]) => q.map((v, i) => ({ location: "P", product: "FG", date: addDays("2026-11-09", 7 * i), qty: v, promo: false, lost_qty: 0, stockout: false, from_journal: false }));
const receipt = (id: string, qty: number, due_date: string) => ({ id, kind: "purchase", location: "P", product: "FG", qty, due_date, source: "PU" });

// 100 wanted on 15 Jan and 50 on 13 Jan, 7 days from the supplier: order by 8 and 6 Jan, both within the week. 150 at 10 is 1,500.
// A third order, wanted on 25 Jan, is to be placed on the 18th: not now. Planned by the day, so each day's need is an order of its own.
T("WEEK-01 what to buy now, one line for a product and supplier", { orders: 2, value: 1500, unpriced: 0, rows: [{ product: "FG", location: "P", supplier: "SUP", orders: 2, qty: 150, order_by: "2027-01-06", late: false }] }, () =>
  brief(co({ settings: { bucket: "day" }, demand: [dem(100, "2027-01-15"), dem(50, "2027-01-13"), dem(70, "2027-01-25")] })).buy);
// Without a price the amount is not known. It is counted apart, not as 0.
T("WEEK-02 an order without a price is said to have none", { value: 0, unpriced: 1 }, () => {
  const b = brief(co({ purchasing_sources: [buy({ price: 0 })], demand: [dem(100, "2027-01-15")] })).buy;
  return { value: b.value, unpriced: b.unpriced };
});

// Ordered for 28 Dec and not here on 4 Jan: 7 days late, and no new day is known. The one for 6 Jan is in time.
T("WEEK-03 a supplier who is late", [{ order: "PO1", supplier: "SUP", product: "FG", qty: 30, due: "2026-12-28", now: null, days_late: 7 }], () =>
  brief(co({ receipts: [receipt("PO1", 30, "2026-12-28"), receipt("PO2", 20, "2027-01-06")] })).suppliers_late);

// 40 in stock and 100 wanted on 6 Jan: 40 then, and the 60 that are bought today come on the 11th. Another 50 are forecast for the
// 25th, in good time: 60 of 150 come late.
T("WEEK-04 an order that can't be met on the day", { customer_orders: 1, demand: { qty: 150, late: 60 }, customers_late: [{ order: "SO1", customer: "P", product: "FG", qty: 100, wanted: "2027-01-06", now: "2027-01-11", unconfirmed: 0 }] }, () => {
  const b = brief(co({ location_products: [lp({ on_hand: 40 })], demand: [dem(100, "2027-01-06", { id: "SO1" }), dem(50, "2027-01-25", { kind: "forecast" })] }));
  return { customer_orders: b.customer_orders, demand: b.demand, customers_late: b.customers_late };
});

// 70 a week, then 105: 15 a day now, 10 before. 100 in stock are gone on the 10th (six days take 90), and 50 come on the 12th. 105 were sold in the week of 28 Dec.
const selling = () => co({ location_products: [lp({ on_hand: 100 })], history: weeks(70, 70, 70, 70, 105, 105, 105, 105), receipts: [receipt("PO", 50, "2027-01-12")] });
T("WEEK-05 what runs out and what sold, as Actual sales shows them", {
  running_out: [{ product: "FG", location: "P", stock: 100, days_left: 6, runs_out_on: "2027-01-10", next_in: { date: "2027-01-12", qty: 50, late: false } }],
  sold: { from: "2026-12-28", to: "2027-01-03", week_over: true, qty: 105, forecast: null, faster: [{ product: "FG", change: 0.5 }], slower: [] } }, () => {
  const b = brief(selling());
  return { running_out: b.running_out, sold: b.sold };
});
// 225 at 15 a day last 15 days, to 18 Jan: past the 14 days a message looks ahead.
T("WEEK-06 what lasts longer than two weeks is not in it", [], () => brief({ ...selling(), location_products: [lp({ on_hand: 225 })], receipts: [] }).running_out);

test("WEEK-07 the message says it in words, with nothing left out", () => {
  const ds = selling(), m = weekMessage(brief(ds), ds);
  assert.equal(m.left_out, 0);
  assert.equal(m.text, ["*T: week of Mon 4 Jan*", "", "*Runs out before more comes: 1*", "• Pump at Pune: gone on Sun 10 Jan, next 50 on Tue 12 Jan", "",
    "*Sold last week* (Mon 28 Dec 2026 to Sun 3 Jan)", "105 units", "Selling faster: Pump +50%", "", "Nothing to buy, no supplier is late."].join("\n"));
});

test("WEEK-08 a long week still fits in a link, and says how much was left out", () => {
  const n = 40, products = Array.from({ length: n }, (_, i) => ({ id: `P${i}`, type: "FG", price: 100, name: `Stainless steel housing, size ${i} & "large"` }));
  const ds = co({ products, purchasing_sources: products.map((p) => buy({ id: `S${p.id}`, product: p.id })), location_products: products.map((p) => lp({ product: p.id })),
    demand: products.flatMap((p, i) => [dem(10 + i, "2027-01-13", { product: p.id, id: `SO${i}` }), dem(5, "2027-01-05", { product: p.id, id: `SX${i}` })]) });
  const b = brief(ds), m = weekMessage(b, ds);
  assert.ok(whatsappLink(m.text).length < 2000 && mailLink(m.subject, m.text).length < 2100, `${whatsappLink(m.text).length}, ${mailLink(m.subject, m.text).length}`);
  const shown = m.text.split("\n").filter((l) => l.startsWith("•")).length;
  assert.ok(shown >= 2);
  assert.equal(shown + m.left_out, b.buy.rows.length + b.customers_late.length);   // nothing goes missing without a word
  assert.equal(new URL(whatsappLink(m.text)).searchParams.get("text"), m.text);
});

test("WEEK-09 no stars in an e-mail, and a name can't break the message", () => {
  const ds = selling();
  ds.products[0].name = "Pump *5*\nHP";
  const text = forMail(weekMessage(brief(ds), ds).text);
  assert.ok(!text.includes("*") && text.includes("• Pump 5 HP at Pune"), text);
});
