// What goes into the books and into cash by week, worked by hand; then the same rules over random companies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runFinance } from "../../server/engine/analytics.ts";
import { purchasingAction } from "../../server/engine/buying.ts";
import { buildAccountingView, exportAccountingTallyXml, exportGstr1Csv } from "../../server/engine/commercial.ts";
import { runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { outsideAction } from "../../server/engine/outside.ts";
import { salesAction } from "../../server/engine/selling.ts";
import { base, buy, dem, lp } from "./fixtures.ts";
import { dice } from "./random.ts";

const START = "2027-01-04";
const near = (a: number | null | undefined, b: number, what = "") => assert.ok(a != null && Math.abs(a - b) <= 0.005, `${what} ${a} is not ${b}`);
const must = (ds: any, action: string, r: object): any => { const x = postActual(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
const supplier = (ds: any, action: string, r: object): any => { const x = purchasingAction(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
const bill = (ds: any, date: string, qty: number, price: number, r: object = {}) => supplier(ds, "enter_invoice", { date, tax: 0, lines: [{ id: "PO1", qty, price }], ...r });
const goBack = (ds: any, qty: number, replace: boolean, r: object = {}) => supplier(ds, "return_goods", { lines: [{ id: "PO1", qty }], stock_type: "unrestricted", replace, note: "cracked", ...r });
const at = (ds: any, day: string) => ({ ...ds, settings: { ...ds.settings, planning_start: day } });
const books = (ds: any) => { const v = buildAccountingView(ds); assert.deepEqual(v.checks.filter((c) => !c.ok), []); return v; };
const on = (ds: any, account: string) => books(ds).balances.find((b) => b.account === account)?.balance ?? 0;
const cash = (ds: any) => { const by: Record<string, number> = {}; for (const w of runFinance(ds).cash!.weeks) for (const [k, x] of Object.entries(w.by)) by[k] = Math.round((by[k] ?? 0) * 100 + (x as number) * 100) / 100; return by; };
const spent = (ds: any) => -Object.entries(cash(ds)).filter(([k]) => k !== "invoices" && k !== "to_bill" && k !== "orders" && k !== "sales").reduce((t, [, x]) => t + x, 0);
/** One order of castings at 100, of a supplier paid at once, with `stock` in the plant at 100 already. */
const castings = (stock = 0, qty = 20, o: any = {}): any => base({
  products: [{ id: "FG", name: "Casting", type: "FG", price: 300, standard_cost: 100 }, { id: "RM", type: "RM", price: 10 }],
  location_products: [lp({ on_hand: stock, unit_cost: 100 })], purchasing_sources: [buy({ price: 100 })], vendors: [{ supplier: "SUP", payment_terms_days: 0 }],
  receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty, due_date: "2027-01-08", price: 100 }], ...o,
});

test("BOOKS-52 a dearer bill, or its delivery cost, goes into stock although it came before the goods", () => {
  // 100 in stock at 100 = 10,000. 20 come on 7 January, billed on the 4th. At 100 each with 400 for delivery they cost 2,400: 12,400.
  // At 120 each they cost 2,400 as well. Nothing is a price difference, and nothing waits for a bill.
  for (const [price, extra] of [[100, { delivery_costs: 400 }], [120, {}]] as const) {
    const ds = must(bill(castings(100), "2027-01-04", 20, price, extra), "receive", { order: "PO1", qty: 20, date: "2027-01-07" });
    near(on(ds, "1400"), 12400, "stock"); near(on(ds, "5220"), 0, "differences"); near(on(ds, "2110"), 0, "not billed"); near(-on(ds, "2100"), 2400, "owed");
    // The other way round it is the same.
    near(on(bill(must(castings(100), "receive", { order: "PO1", qty: 20, date: "2027-01-04" }), "2027-01-07", 20, price, extra), "1400"), 12400);
  }
  // In two lots of 8 and 12: 8 x 120 = 960 after the first, all 2,400 after the second.
  const half = must(bill(castings(100), "2027-01-04", 20, 120), "receive", { order: "PO1", qty: 8, date: "2027-01-05" });
  near(on(half, "1400"), 10960);
  near(on(must(half, "receive", { order: "PO1", qty: 12, date: "2027-01-07" }), "1400"), 12400);
});

test("BOOKS-53 a bill entered late, with an earlier date, leaves the vouchers already posted alone", () => {
  // 20 at $10 come on 5 January at 84 rupees: 16,800. 5 are sold on the 6th: 4,200. On the 11th the bill of the 4th is entered at 86:
  // 17,200, so 400 more, 300 of it on the 15 in stock and 100 on the 5 sold. January 5 and 6 stay at 16,800 and 4,200.
  const ds0 = castings(0, 20, { locations: [{ id: "P", type: "plant" }, { id: "SUP", type: "supplier" }, { id: "C", type: "customer" }], purchasing_sources: [buy({ price: 10, currency: "USD" })], demand: [dem(5, "2027-01-08", { id: "SO1", location: "C" })], lanes: [{ id: "PC", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: 1 }] }] });
  ds0.settings.fx_rates = { USD: 84 }; Object.assign(ds0.receipts[0], { price: 10, currency: "USD" });
  const got = must(ds0, "receive", { order: "PO1", qty: 20, date: "2027-01-05" }), sold = must(got, "deliver", { order: "SO1", ship_from: "P", qty: 5, date: "2027-01-06" });
  const sums = (ds: any) => books(ds).vouchers.filter((v) => v.type === "goods_receipt" || v.type === "cogs").map((v) => [v.date, v.lines.reduce((t, l) => t + l.debit, 0)]);
  assert.deepEqual(sums(sold), [["2027-01-05", 16800], ["2027-01-06", 4200]]);
  const late = bill(at(sold, "2027-01-11"), "2027-01-04", 20, 10, { fx_rate: 86 }), v = books(late).vouchers.find((x) => x.type === "supplier_invoice")!;
  assert.deepEqual(sums(late), [["2027-01-05", 16800], ["2027-01-06", 4200]]);
  assert.ok(v.date > "2027-01-05", `booked on ${v.date}, among what was posted before`);
  assert.equal(late.supplier_invoices[0].date, "2027-01-04", "its own date is what was printed on it");
  near(-on(late, "2100"), 17200); near(on(late, "1400"), 12900, "15 at 860"); near(on(late, "2110"), 0);
});

test("BOOKS-54 what replaces goods sent back is not paid for a second time", () => {
  // 20 at 100 came, 5 went back to be replaced. The bill is for 20: 2,000, now or once the 5 are here. Credited instead: 15, 1,500.
  const got = must(castings(), "receive", { order: "PO1", qty: 20 }), back = (replace: boolean) => goBack(got, 5, replace);
  near(spent(got), 2000);
  near(spent(back(true)), 2000);
  near(spent(must(back(true), "receive", { order: "PO1", qty: 5 })), 2000);
  near(spent(back(false)), 1500);
  // 12 of 20 came and 5 of those went back to be replaced: still 20 to pay.
  near(spent(goBack(must(castings(), "receive", { order: "PO1", qty: 12 }), 5, true)), 2000);
});

test("BOOKS-55 an order confirmed for less is paid for what was confirmed, however much of it is here", () => {
  // 20 ordered at 100, 8 confirmed: 800. With 5 received, 500 waits for the bill and 3 are to come: 800 still.
  const ds = castings(); ds.receipts[0].confirmed_qty = 8;
  near(spent(ds), 800);
  near(spent(must(ds, "receive", { order: "PO1", qty: 5 })), 800);
  near(spent(must(must(ds, "receive", { order: "PO1", qty: 5 }), "receive", { order: "PO1", qty: 3 })), 800);
});

test("BOOKS-56 a job worker's charge stays in cash by week when a new week starts", () => {
  // 20 pieces at 50 = 1,000, before the parts go, after, and in the week after; and once the goods are back the bill is still to come.
  const ds = base({ products: [{ id: "FG", type: "FG", price: 100 }, { id: "RM", type: "RM", price: 10 }], location_products: [lp(), lp({ product: "RM", on_hand: 40, unit_cost: 10 })], vendors: [{ supplier: "SUP", payment_terms_days: 0 }],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 2 }], operations: [{ seq: 10, subcontract: { supplier: "SUP", workdays: 3, cost_per_unit: 50 } }] }],
    receipts: [{ id: "PR1", kind: "production", source: "MK", location: "P", product: "FG", qty: 20, start_date: START, due_date: "2027-01-13" }] });
  near(spent(ds), 1000, "before");
  const sent = outsideAction(ds, "send_parts", { production_order: "PR1", date: START }).dataset as any;
  near(spent(sent), 1000, "parts sent");
  near(spent(at(sent, "2027-01-11")), 1000, "the week after");
  const some = outsideAction(at(sent, "2027-01-11"), "back_processed", { id: sent.challans[0].id, qty: 8, date: "2027-01-11" }).dataset as any;
  near(spent(some), 1000, "8 back: 400 to bill, 600 to come");
});

test("BOOKS-57 the dispatch of a transfer that has arrived can't be taken back before the receipt", () => {
  // 100 at the plant, 20 sent and received at the depot. Taken back at the plant as well they would be 120 in all.
  const ds = castings(100, 20, { lanes: [{ id: "PD", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 2 }] }], receipts: [{ id: "TR1", kind: "transfer", source: "PD", location: "DC", product: "FG", qty: 20, start_date: START, due_date: "2027-01-06" }] });
  const sent = must(ds, "ship", { order: "TR1", qty: 20 }), here = must(sent, "receive", { order: "TR1", qty: 20, date: "2027-01-06" });
  const move = (d: any, type: string) => d.movements.find((m: any) => m.type === type).id, stock = (d: any) => ["P", "DC"].map((l) => d.location_products.find((x: any) => x.location === l && x.product === "FG")?.on_hand ?? 0);
  const no = postActual(here, { action: "reverse", movement: move(here, "transfer_out"), date: "2027-01-06" } as never);
  assert.equal(no.report.ok, false); assert.match(no.report.message, /Reverse the receipt there first/);
  const undone = must(here, "reverse", { movement: move(here, "receipt"), date: "2027-01-06" });
  assert.deepEqual(stock(undone), [80, 0]); near(on(undone, "1410"), 2000, "on the way");
  const all = must(undone, "reverse", { movement: move(here, "transfer_out"), date: "2027-01-06" });
  assert.deepEqual(stock(all), [100, 0]); near(on(all, "1410"), 0); near(on(all, "1400"), 10000);
});

test("BOOKS-57b nor can a delivery whose goods the customer sent back be taken back whole", () => {
  // 100 at the plant, 20 delivered, 5 sent back: 85 here. The delivery taken back as well would make 105.
  const ds = castings(100, 20, { demand: [dem(20, "2027-01-08", { id: "SO1", location: "C" })], lanes: [{ id: "PC", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: 1 }] }] });
  const sell = (d: any, action: string, r: object): any => { const x = salesAction(d, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
  const sent = must(ds, "deliver", { order: "SO1", ship_from: "P", qty: 20 }), back = sell(sell(sent, "create_return", { customer: "C", product: "FG", qty: 5, order: "SO1" }), "receive_return", { id: "RET-00001" });
  const sale = sent.movements.find((m: any) => m.type === "sale").id, x = postActual(back, { action: "reverse", movement: sale, date: START } as never);
  assert.equal(x.report.ok, false); assert.match(x.report.message, /came back from the customer already/);
  const none = must(must(back, "reverse", { movement: back.returns[0].movements[0] }), "reverse", { movement: sale });
  assert.equal(none.location_products.find((l: any) => l.location === "P" && l.product === "FG").on_hand, 100);
});

test("BOOKS-55b goods sent back for credit don't bring the rest of the supplier's promise back", () => {
  // 20 ordered, 14 confirmed, 14 received, 9 sent back for good: nothing more comes, so the plan has the 5 that are here and buys the
  // other 15 of the 20 wanted. 14 were 1,400; less the 9: 500 to pay for them and 1,500 for the new ones.
  const ds = castings(0, 20, { demand: [dem(20, "2027-01-25", { id: "SO1" })] }); ds.receipts[0].confirmed_qty = 14;
  const back = goBack(must(ds, "receive", { order: "PO1", qty: 14 }), 9, false), bought = runPlan(back).orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0);
  assert.equal(bought, 15);
  near(spent(back), 2000);
});

test("BOOKS-58 a receipt that is part free, part blocked is taken back once", () => {
  // 20 at 100 came: stock 2,000, not billed 2,000. 8 are blocked. The receipt taken back: nothing in stock, nothing to bill.
  const got = must(castings(), "receive", { order: "PO1", qty: 20 }), held = must(got, "move", { location: "P", product: "FG", qty: 8, to_type: "blocked" });
  const back = must(held, "reverse", { movement: got.movements.find((m: any) => m.type === "receipt").id });
  near(on(back, "1400"), 0, "stock"); near(on(back, "2110"), 0, "not billed"); near(on(back, "5220"), 0, "differences");
});

test("BOOKS-59 two payments of one bill have two numbers, in the books and in Tally", () => {
  // Two receipts without a reference on INV-1, and two payments of one bank reference on PI-1: four vouchers, four numbers.
  const inv = { id: "INV-1", kind: "invoice", customer: "C", date: START, due_date: START, tax_rate: 0, lines: [{ product: "FG", qty: 10, price: 100 }], payments: [{ date: "2027-01-05", amount: 400 }, { date: "2027-01-06", amount: 600 }] };
  const ds = bill(must(castings(), "receive", { order: "PO1", qty: 20 }), START, 20, 100);
  Object.assign(ds, { invoices: [inv] }); ds.supplier_invoices[0].payments = [{ date: "2027-01-05", amount: 500, reference: "UTR7" }, { date: "2027-01-06", amount: 500, reference: "utr7 " }];
  const paid = books(ds).vouchers.filter((v) => v.type.endsWith("_payment"));
  assert.equal(paid.length, 4);
  assert.equal(new Set(paid.map((v) => v.document.toUpperCase().trim())).size, 4, paid.map((v) => v.document).join(", "));
  assert.ok(paid.every((v) => !/:\s*$/.test(v.document)), "a number that ends in nothing");
  const numbers = [...exportAccountingTallyXml(ds).text.matchAll(/<VOUCHERNUMBER>([^<]*)</g)].map((m) => m[1].toUpperCase());
  assert.equal(new Set(numbers).size, numbers.length);
});

test("BOOKS-RANDOM over random orders the books agree, no voucher changes afterwards, and what is still to pay is what is left of the orders", () => {
  for (let seed = 1; seed <= 700; seed++) {   // from the 151st on the books were begun before the update, which kept no bill's place among the vouchers; from the 401st on it comes in the middle of a day
    const pick = ((d) => (n: number) => d.int(0, n - 1))(dice(seed)), qty = 10 + pick(40), price = 100, foreign = seed % 3 === 0, stock = pick(3) * 50;
    let ds = castings(stock, qty), day = START, wanted = qty, billed = 0, owed = 0, paidIn = 0, back = 0, worth = stock * 100, plain = true;
    if (foreign) { ds.settings.fx_rates = { USD: 80 }; ds.purchasing_sources[0] = buy({ price: 1.25, currency: "USD" }); Object.assign(ds.receipts[0], { price: 1.25 }); }
    if (seed % 5 === 0) ds.receipts[0].confirmed_qty = wanted = 1 + pick(qty);
    const say: string[] = [], seen = new Map<string, string>(), paper = new Map<string, [number, number, number]>(), money = foreign ? 80 : 1;
    const open = () => ds.receipts.find((r: any) => r.id === "PO1")?.qty ?? 0, here = () => ds.location_products.find((l: any) => l.location === "P" && l.product === "FG")?.on_hand ?? 0;
    let last = START;
    for (let k = 0; k < 9; k++) {
      day = new Date(Date.parse(last) + (pick(3) + (seed > 150 && seed <= 400 && k === 5 ? 1 : 0)) * 864e5).toISOString().slice(0, 10);   // (the update comes overnight, or during the day)
      ds = at(ds, last = day);
      if (seed > 150 && k === 5) {
        ds = { ...ds, supplier_invoices: ds.supplier_invoices?.map(({ booked_after: _, booked_on: __, cancelled_entry: ___, ...i }: any) => i) }; say.push("the update");
        seen.clear();
        for (const x of buildAccountingView(ds).vouchers) if (x.type !== "opening") seen.set(`${x.type} ${x.document}`, JSON.stringify([x.date, x.lines.map((l) => [l.account, l.debit, l.credit])]));
      }
      if (pick(3) === 0 && !(seed > 150 && k >= 5)) day = new Date(Date.parse(day) - pick(3) * 864e5).toISOString().slice(0, 10);   // entered a day or two late
      const what = pick(9);
      if (what <= 1 && open() > 0 && wanted > paidIn) { const n = Math.min(open(), wanted - paidIn, 1 + pick(qty)); ds = must(ds, "receive", { order: "PO1", qty: n, date: day }); paidIn += n; say.push(`${day} receive ${n}`); }
      else if (what <= 3 && billed < wanted && back === 0) {   // before the goods or after them, dated today or earlier, dearer or not
        const n = 1 + pick(wanted - billed), dear = [100, 120, 95][pick(3)], extra = pick(2) * 40, rate = foreign ? 80 + pick(2) * 4 : 1, dated = new Date(Date.parse(day) - pick(4) * 864e5).toISOString().slice(0, 10);
        ds = bill(ds, dated, n, dear / 100 * (foreign ? 1.25 : 100), { delivery_costs: extra / money, ...(foreign ? { fx_rate: rate } : {}) });
        const total = Math.round(100 * (n * dear + extra) / money) / 100 * money;   // the bill is rounded in its own currency
        paper.set(ds.supplier_invoices.at(-1).id, [n, total, total / money * rate]); billed += n; owed += total; worth += total / money * rate; say.push(`${day} bill of ${dated} for ${n} at ${dear} and ${extra}${foreign ? ` at a rate of ${rate}` : ""}`);
      }
      else if (what === 4 && paidIn > 0 && back === 0 && here() > 0) { const n = Math.min(here(), paidIn, 1 + pick(9)); try { ds = goBack(ds, n, pick(2) === 0 && !(seed % 5 === 0), { date: day }); } catch { continue; } back = n; if (!ds.supplier_returns[0].replace) { wanted -= n; paidIn -= n; } else paidIn -= n; plain = false; say.push(`${day} send back ${n}${ds.supplier_returns[0].replace ? " to be replaced" : ""}`); }
      else if (what === 5 && here() > 1) { try { ds = must(ds, "move", { location: "P", product: "FG", qty: 1 + pick(here() - 1), to_type: "blocked" }); say.push(`${day} block some`); } catch { continue; } }
      else if (what === 6 && back === 0) {
        const undone = new Set(ds.movements?.map((m: any) => /^Reversal of (.+)$/.exec(m.note ?? "")?.[1])), m = (ds.movements ?? []).find((x: any) => x.type === "receipt" && !undone.has(x.id) && !/^Reversal/.test(x.note ?? ""));
        if (m) { ds = must(ds, "reverse", { movement: m.id, date: day }); paidIn -= m.qty; plain = false; say.push(`${day} reverse ${m.id} of ${m.qty}`); }
      }
      else if (what === 8 && back === 0) {   // a bill that was wrong is cancelled
        const inv = ds.supplier_invoices?.filter((i: any) => !i.cancelled && !i.payments?.length).at(-1);
        if (inv && day >= inv.date) { ds = supplier(ds, "cancel_invoice", { po: inv.id, date: day }); const [n, total, value] = paper.get(inv.id)!; billed -= n; owed -= total; worth -= value; say.push(`${day} cancel ${inv.id}`); }
      }
      else if (what === 7) { const inv = (ds.supplier_invoices ?? []).find((i: any) => !i.cancelled && !(i.payments ?? []).length); if (inv) { const part = Math.round(25 * (inv.lines.reduce((t: number, l: any) => t + l.qty * l.price, 0) + inv.delivery_costs)) / 100; inv.blocks = []; inv.payments = [{ date: day, amount: part, reference: "UTR1" }, { date: day, amount: part, reference: "UTR1" }]; owed -= 2 * part * money; say.push(`${day} pay half`); } }
      const about = `company ${seed}: ${say.join("; ")}`, v = buildAccountingView(ds);
      assert.deepEqual(v.checks.filter((c) => !c.ok).map((c) => `${c.what} ${c.why}`), [], about);
      const now = new Map(v.vouchers.filter((x) => x.type !== "opening").map((x) => [`${x.type} ${x.document}`, JSON.stringify([x.date, x.lines.map((l) => [l.account, l.debit, l.credit])])]));
      assert.equal(now.size, v.vouchers.filter((x) => x.type !== "opening").length, `two vouchers of one number. ${about}`);
      for (const [n, was] of seen) assert.equal(now.get(n), was, `${n} changed. ${about}`);
      for (const [n, x] of now) seen.set(n, x);
    }
    const about = `company ${seed}: ${say.join("; ")}`;
    // still to pay: the bills' open amounts, and what is ordered, or confirmed, and not billed, at the order's price
    near(spent({ ...ds, settings: { ...ds.settings, planning_start: START } }), owed + (wanted - billed) * price, `to pay, ${about}`);
    // all of it here and nothing gone again: the stock is worth what was paid for it, whichever came first
    if (plain && paidIn >= billed) near(on(ds, "1400"), worth + (paidIn - billed) * price, `stock, ${about}`);
  }
});

test("BOOKS-57-RANDOM goods sent between places are never more or fewer than they were, however the steps are taken back", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const pick = ((d) => (n: number) => d.int(0, n - 1))(dice(seed)), qty = 5 + pick(40), say: string[] = [];
    let ds = castings(100, qty, { lanes: [{ id: "PD", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 2 }] }], receipts: [{ id: "TR1", kind: "transfer", source: "PD", location: "DC", product: "FG", qty, start_date: START, due_date: "2027-01-06" }] });
    for (let k = 0; k < 9; k++) {
      const undone = new Set((ds.movements ?? []).map((m: any) => /^Reversal of (.+)$/.exec(m.note ?? "")?.[1])), left = (ds.movements ?? []).filter((m: any) => !undone.has(m.id) && !/^Reversal/.test(m.note ?? "")), what = pick(4), one = left[pick(Math.max(1, left.length))];
      const x = what < 2 ? postActual(ds, { action: what ? "ship" : "receive", order: "TR1", qty: 1 + pick(qty), date: START } as never) : one ? postActual(ds, { action: "reverse", movement: one.id, date: START } as never) : null;
      if (!x?.report.ok) continue;   // refused: nothing may have changed
      ds = x.dataset; say.push(what < 2 ? `${what ? "ship" : "receive"}` : `reverse ${one.id} ${one.type}`);
      const here = ds.location_products.filter((l: any) => l.product === "FG").reduce((t: number, l: any) => t + l.on_hand, 0), way = on(ds, "1410");
      assert.ok(way >= -0.005, `on the way ${way}, company ${seed}: ${say.join("; ")}`);
      near(here * 100 + way, 10000, `company ${seed}: ${say.join("; ")}`);
    }
  }
});

test("BOOKS-56-RANDOM what a run costs in all stays the same as parts go out, goods come back and weeks begin", () => {
  for (let seed = 1; seed <= 80; seed++) {
    const pick = ((d) => (n: number) => d.int(0, n - 1))(dice(seed)), qty = 5 + pick(40), charge = 10 + pick(90), say: string[] = [];
    let ds = base({ settings: { horizon_days: 42 }, vendors: [{ supplier: "SUP", payment_terms_days: pick(8) }], location_products: [lp(), lp({ product: "RM", on_hand: 200, unit_cost: 10 })],
      production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 2 }], operations: [{ seq: 10, subcontract: { supplier: "SUP", workdays: 3, cost_per_unit: charge } }] }],
      receipts: [{ id: "PR1", kind: "production", source: "MK", location: "P", product: "FG", qty, start_date: START, due_date: "2027-01-13" }] }), left = qty, day = START;
    for (let k = 0; k < 7; k++) {
      const what = pick(3), jw = ds.challans?.find((c: any) => !c.closed_on);
      if (what === 0) { day = new Date(Date.parse(day) + (1 + pick(4)) * 864e5).toISOString().slice(0, 10); ds = at(ds, day); say.push(`to ${day}`); }
      else if (!jw && left > 0) { ds = outsideAction(ds, "send_parts", { production_order: "PR1", date: day }).dataset; say.push("send"); }
      else if (jw && left > 0) { const n = 1 + pick(left); ds = outsideAction(ds, "back_processed", { id: jw.id, qty: n, date: day }).dataset; left -= n; say.push(`${n} back`); }
      near(spent(ds), qty * charge, `company ${seed}, ${qty} at ${charge}: ${say.join("; ")}`);
    }
  }
});

/** 10 sold at 200 and bought at 100, sent by the supplier straight to the customer on the 20th; `gone` of them went on 4 January, `billed` were billed by the supplier that day. */
const direct = (gone: number, billed: number, wanted = "2027-01-20", terms = 7, qty = 10): any => {
  let ds: any = castings(0, 0, { settings: { horizon_days: 42 }, receipts: [], locations: [{ id: "P", type: "plant" }, { id: "C", type: "customer" }, { id: "SUP", type: "supplier" }], vendors: [{ supplier: "SUP", payment_terms_days: terms }], customers: [{ customer: "C", payment_terms_days: 0 }] });
  const out = (action: string, r: object) => { const x = outsideAction(ds, action, { date: START, ...r } as never); ds = x.dataset; };
  out("order", { customer: "C", product: "FG", supplier: "SUP", qty, wanted }); out("send_order", { id: "TP-00001" });
  if (gone) out("dispatch", { id: "TP-00001", qty: gone });
  return billed ? supplier(ds, "enter_invoice", { supplier: "SUP", reference: "S-1", tax: 0, lines: [{ id: "TP-00001", qty: billed, price: 100 }] }) : ds;
};
const paidByWeek = (ds: any) => runFinance(ds).cash!.weeks.slice(0, 6).map((w) => ["to_invoice", "purchase_orders", "supplier_invoices"].reduce((t, k) => t - ((w.by as Record<string, number>)[k] ?? 0), 0));

test("BOOKS-79 a direct dispatch billed in full before all of it went is paid once, in the week of the bill", () => {
  // 10 at 100, 7 days to pay. 4 went on the 4th. Billed for all 10 on the 4th: 1,000 on the 11th, the second week, and nothing after.
  // Not billed: 400 for the 4 on the 11th, and 600 for the 6 that go on the 20th, on the 27th: the fourth week.
  assert.deepEqual(paidByWeek(direct(4, 10)), [0, 1000, 0, 0, 0, 0]);
  assert.deepEqual(paidByWeek(direct(4, 0)), [0, 400, 0, 600, 0, 0]);
});
test("BOOKS-79-RANDOM what is billed is paid when the bill is due, what went when it would be, and the rest after it goes", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), qty = d.int(1, 30), gone = d.int(1, qty), billed = d.int(0, qty), terms = d.int(0, 14), goes = d.int(0, 27), weeks = [0, 0, 0, 0, 0, 0], pay = (n: number, on: number) => (weeks[Math.floor((on + terms) / 7)] += Math.max(0, n) * 100);
    pay(billed, 0); pay(gone - billed, 0); pay(qty - Math.max(gone, billed), goes);
    assert.deepEqual(paidByWeek(direct(gone, billed, new Date(Date.parse(START) + goes * 864e5).toISOString().slice(0, 10), terms, qty)), weeks, `company ${seed}: ${qty}, ${gone} gone, ${billed} billed`);
  }
});

test("BOOKS-80 an order without a price of its own is checked at what its goods came in for", () => {
  // 20 come at the supplier's price of 100: 2,000 not billed. The price goes up to 120 afterwards: still 2,000.
  const ds = castings(0); delete ds.receipts[0].price;
  const here = must(ds, "receive", { order: "PO1", qty: 20 }); here.purchasing_sources[0].price = 120;
  near(-on(here, "2110"), 2000);
});
test("BOOKS-80-RANDOM a new price from the supplier never changes what came before it, nor sets off the books check", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), qty = d.int(10, 60), came: number[] = [];
    let ds = castings(0, qty), left = qty; delete ds.receipts[0].price;
    for (let k = 0; k < 6; k++) {
      const price = ds.purchasing_sources[0].price;
      if (d.chance(0.5)) { ds = structuredClone(ds); ds.purchasing_sources[0].price = d.pick([80, 95, 100, 120, 150]); }
      else if (left > 0) { const n = d.int(1, left); ds = must(ds, "receive", { order: "PO1", qty: n }); left -= n; came.push(...Array(n).fill(price)); }
      else if (came.length) { const n = d.int(1, came.length); ds = bill(ds, START, n, price); came.splice(0, n); }   // the first that came are billed first
      near(-on(ds, "2110"), came.reduce((t, x) => t + x, 0), `company ${seed}, step ${k}`);
    }
  }
});

/** An account's balance at the end of a day. */
const until = (ds: any, account: string, to: string) => buildAccountingView(ds, undefined, to).balances.find((b) => b.account === account)?.balance ?? 0;
test("BOOKS-81 an invoice cancelled in December stays in November's books and tax return, and is taken back in December's", () => {
  // Bought: 20 come on 10 November at 100 and are billed that day at 120, with 432 of tax: 2,832 owed, 2,400 in stock. Cancelled on 3 December: nothing owed, and the goods are at 2,000 again, not billed.
  const day = "2026-11-10", nov = "2026-11-30", ds0 = castings(0); ds0.settings.planning_start = day; ds0.receipts[0].due_date = day;
  const ds = supplier(at(bill(must(ds0, "receive", { order: "PO1", qty: 20, date: day }), day, 20, 120, { tax: 432 }), "2026-12-03"), "cancel_invoice", { po: "SI-00001", date: "2026-12-03" });
  books(ds);
  assert.deepEqual(["2100", "1250", "1400", "2110"].map((a) => until(ds, a, nov)), [-2832, 432, 2400, 0]);
  assert.deepEqual(["2100", "1250", "1400", "2110"].map((a) => until(ds, a, "2026-12-31")), [0, 0, 2000, -2000]);
  // Sold: 10 at 300 on 10 November, 3,000 with 540 of tax. Cancelled on 3 December.
  const sold: any = { ...ds0, receipts: [], invoices: [{ id: "INV-1", kind: "invoice", customer: "C", date: day, due_date: day, lines: [{ order: "S1", product: "FG", qty: 10, price: 300, tax_rate: 0.18 }], tax_rate: 0.18, payments: [] }] };
  const off = salesAction(at(sold, "2026-12-03"), { action: "cancel_invoice", id: "INV-1", date: "2026-12-03" } as never).dataset as any;
  books(off);
  assert.deepEqual(["1200", "4100", "2200"].map((a) => until(off, a, nov)), [3540, -3000, -540]);
  assert.deepEqual(["1200", "4100", "2200"].map((a) => until(off, a, "2026-12-31")), [0, 0, 0]);
  const taxable = (from: string, to: string) => exportGstr1Csv(off, from, to).text.trim().split("\n").slice(1).map((l) => Number(l.split(",")[7]));
  assert.deepEqual([taxable("2026-11-01", nov), taxable("2026-12-01", "2026-12-31"), taxable("2026-11-01", "2026-12-31")], [[3000], [-3000], []]);
});

/** Sold at 1,000 each: 10 ordered by C, who pays after a week. */
const sale = (tax = 0, qty = 10): any => { const ds: any = castings(100, 0, { receipts: [], locations: [{ id: "P", type: "plant" }, { id: "C", type: "customer" }, { id: "SUP", type: "supplier" }], demand: [dem(qty, START, { id: "S1", location: "C", price: 1000 })], customers: [{ customer: "C", payment_terms: "Net 7" }], sales: { tax_rate: tax } }); return ds; };
const sell = (ds: any, action: string, r: object = {}): any => { const x = salesAction(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
const comesIn = (ds: any) => { const c = cash(ds); return (c.invoices ?? 0) + (c.to_bill ?? 0); };
const sendsBack = (ds: any, qty: number) => { const r = sell(ds, "create_return", { customer: "C", order: "S1", product: "FG", qty }); return sell(r, "receive_return", { id: r.returns.at(-1).id }); };
test("BOOKS-82 goods a customer sent back are no money coming in, credited or not", () => {
  // 10 at 1,000 left: 10,000 to come. 3 are back: 7,000, whether they were billed or not, and the same once they are credited.
  for (const billed of [true, false]) {
    const gone = must(sale(), "deliver", { order: "S1", ship_from: "P", qty: 10 }), ds = billed ? sell(gone, "create_invoices") : gone, back = sendsBack(ds, 3);
    assert.deepEqual([comesIn(ds), comesIn(back), comesIn(sell(back, "credit_return", { id: back.returns[0].id }))], [10000, 7000, 7000]);
  }
});
test("BOOKS-82-RANDOM what customers will pay is what they kept, however it is billed, sent back and credited", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), qty = d.int(4, 40), tax = d.pick([0, 0.18]), say: string[] = [];
    let ds = sale(tax, qty), gone = 0, billed = 0, back = 0;
    for (let k = 0; k < 7; k++) {
      const what = d.int(0, 3), open = ds.returns?.find((r: any) => r.received_on && !r.credit_note);
      if (what === 0 && gone < qty) { const n = d.int(1, qty - gone); ds = must(ds, "deliver", { order: "S1", ship_from: "P", qty: n }); gone += n; say.push(`${n} left`); }
      else if (what === 1 && gone > billed) { ds = sell(ds, "create_invoices"); billed = gone; say.push("billed"); }
      else if (what === 2 && gone > back) { const n = d.int(1, gone - back); ds = sendsBack(ds, n); back += n; say.push(`${n} back`); }
      else if (what === 3 && open) { ds = sell(ds, "credit_return", { id: open.id }); say.push("credited"); }
      if (tax === 0) near(comesIn(ds), (gone - back) * 1000, `company ${seed}: ${say.join("; ")}`);
    }
    const papers = (ds.invoices ?? []).reduce((t: number, i: any) => t + (i.kind === "credit_note" ? -1 : 1) * i.lines.reduce((x: number, l: any) => x + l.qty * l.price * (1 + (l.tax_rate ?? i.tax_rate ?? 0)), 0), 0), loose = (ds.returns ?? []).filter((r: any) => !r.credit_note).reduce((t: number, r: any) => t + r.qty * 1000 * (1 + tax), 0);
    if (gone && billed === gone) near(comesIn(ds), papers - loose, `with tax, company ${seed}: ${say.join("; ")}`);
  }
});

test("BOOKS-82b goods bought in dollars before there was a rate are worth what the first rate makes them", () => {
  // 10 at 5 dollars, no rate known: no value, and that is said. The rate is entered as 80: 10 x 5 x 80 = 4,000 in stock and not billed.
  const ds = castings(0, 10); ds.products[0].standard_cost = undefined; delete ds.location_products[0].unit_cost; ds.purchasing_sources[0] = buy({ price: 5, currency: "USD" }); ds.receipts[0].price = 5;
  const x = postActual(ds, { action: "receive", order: "PO1", qty: 10, date: START } as never), rated = (d: any) => ({ ...d, settings: { ...d.settings, fx_rates: { USD: 80 } } });
  assert.deepEqual([on(x.dataset, "1400"), /No exchange rate is set for USD/.test(x.report.message), on(rated(x.dataset), "1400"), on(rated(x.dataset), "2110")], [0, true, 4000, -4000]);
  // received by an earlier version, that wrote 5 down as 5 rupees: it is the same
  const old = structuredClone(x.dataset) as any; old.movements[0].unit_cost = 5;
  near(on(rated(old), "1400"), 4000);
});
test("BOOKS-82b-RANDOM the day a rate is entered makes no difference to what the goods cost", () => {
  for (let seed = 1; seed <= 120; seed++) {
    const d = dice(seed), qty = d.int(5, 40), price = d.int(1, 9), rate = d.pick([80, 1.1, 0.5]), enters = d.int(0, 4), steps = Array.from({ length: 5 }, () => ({ back: d.chance(0.3), n: d.int(1, qty) }));
    const [early, late] = [0, enters].map((when) => {
      let ds = castings(0, qty), left = qty; ds.products[0].standard_cost = undefined; delete ds.location_products[0].unit_cost; ds.purchasing_sources[0] = buy({ price, currency: "USD" }); ds.receipts[0].price = price;
      steps.forEach((s, k) => {
        if (k === when) ds.settings = { ...ds.settings, fx_rates: { USD: rate } };
        if (s.back && qty - left >= s.n) { ds = goBack(ds, s.n, true); left += s.n; } else if (left >= s.n) { ds = must(ds, "receive", { order: "PO1", qty: s.n }); left -= s.n; }
      });
      near(on(ds, "1400"), (qty - left) * price * rate, `company ${seed}, the rate at step ${when}`);
      return [on(ds, "1400"), on(ds, "2110"), on(ds, "5220")];
    });
    assert.deepEqual(late, early, `company ${seed}`);
  }
});

const cancelBill = (ds: any, date: string, id = ds.supplier_invoices.at(-1).id) => supplier(ds, "cancel_invoice", { po: id, date });
/** A bill as it was kept before its place among the vouchers was. */
const old = (ds: any) => ({ ...ds, supplier_invoices: ds.supplier_invoices.map((i: any, n: number, all: any[]) => { if (n < all.length - 1) return i; const { booked_after: _, booked_on: __, ...rest } = i; return rest; }) });

test("BOOKS-118 a bill entered before the update can be cancelled", () => {
  // 20 castings at 100 come on the 4th and are billed on the 5th; the bill is cancelled on the 6th. They are here and not billed: 2,000
  const ds = cancelBill(old(bill(must(castings(), "receive", { order: "PO1", qty: 20 }), "2027-01-05", 20, 100)), "2027-01-06");
  near(on(ds, "1400"), 2000, "stock"); near(-on(ds, "2110"), 2000, "not billed"); near(on(ds, "2100"), 0, "owed");
  const debits = books(ds).balances.reduce((t, b) => t + b.balance, 0);
  near(debits, 0, "debits less credits");
});

test("BOOKS-119 cancelling a wrong bill leaves goods that came after it alone", () => {
  // 10 come at 100 and are billed at 200 by mistake: 2,000. They are sold. 10 more come at 100, and the bill is cancelled: those 10 are worth 1,000
  let ds = must(castings(), "receive", { order: "PO1", qty: 10 });
  ds = bill(ds, START, 10, 200);
  near(on(ds, "1400"), 2000);
  const sold = must(ds, "scrap", { location: "P", product: "FG", qty: 10, date: "2027-01-05" }), more = must(sold, "receive", { order: "PO1", qty: 10, date: "2027-01-06" });
  const now = cancelBill(more, "2027-01-07");
  near(on(now, "1400"), 1000, "stock"); near(-on(now, "2110"), 2000, "not billed"); near(on(now, "5220"), -1000, "differences");   // the 1,000 too much the goods that left were worth
  // half of them gone: 5 at 200 and 10 at 100 are 2,000, less the 5 x 100 still in it
  near(on(cancelBill(must(must(ds, "scrap", { location: "P", product: "FG", qty: 5, date: "2027-01-05" }), "receive", { order: "PO1", qty: 10, date: "2027-01-06" }), "2027-01-07"), "1400"), 1500);
});

test("BOOKS-120 what a bill put on top of goods that came later is taken off once", () => {
  // 50 at 100 in stock. 20 are billed at 110 and then come; bill and receipt are both undone, in either order: 5,000 and no difference
  const here = must(bill(castings(50), START, 20, 110), "receive", { order: "PO1", qty: 20, date: "2027-01-05" });
  near(on(here, "1400"), 7200);
  const back = (ds: any, date: string) => must(ds, "reverse", { movement: ds.movements.at(-1).id, date });
  for (const ds of [back(cancelBill(here, "2027-01-06"), "2027-01-07"), cancelBill(back(here, "2027-01-06"), "2027-01-07")]) {
    near(on(ds, "1400"), 5000, "stock"); near(on(ds, "5220"), 0, "differences"); near(on(ds, "2110"), 0, "not billed");
  }
});

test("BOOKS-118-RANDOM a bill that is cancelled leaves the stock and what is not billed as if it had never been entered", () => {
  // Several bills on an order, goods on their way to a depot and back out, goods sent back to the supplier, and bills from before the update: whatever happened, the
  // stock everywhere, what is on its way and what is not billed are what they are without the cancelled bills.
  let cancelledAll = 0, moved = 0, back = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const d = dice(seed), pick = (n: number) => d.int(0, n - 1), qty = 10 + pick(40), say: string[] = [], several = seed % 2 === 0;
    let ds = castings(pick(3) * 25, qty), billed = 0, day = START;
    ds.locations.push({ id: "D", name: "Depot", type: "dc" });
    ds.location_products.push(lp({ location: "D", on_hand: 0, unit_cost: 100 }));
    ds.lanes = [...(ds.lanes ?? []), { id: "L", origin: "P", destination: "D", modes: [{ mode: "truck_ltl", transit_days: 1, default: true }] }];
    ds.receipts.push({ id: "TO1", kind: "transfer", source: "L", location: "D", product: "FG", qty: 60, due_date: "2027-01-20" });
    for (let k = 0; k < 14; k++) {
      day = new Date(Date.parse(day) + pick(2) * 864e5).toISOString().slice(0, 10);
      ds = at(ds, day);
      const what = pick(11), live = (ds.supplier_invoices ?? []).filter((i: any) => !i.cancelled), n = 1 + pick(15);
      try {
        if (what <= 1) { ds = must(ds, "receive", { order: "PO1", qty: Math.min(n, ds.receipts.find((r: any) => r.id === "PO1").qty), date: day }); say.push(`receive ${ds.movements.at(-1).qty}`); }
        else if (what <= 3 && billed < qty && (several || !live.length)) {
          const q = Math.min(n, qty - billed), price = [100, 200, 110, 80][pick(4)], was = pick(3) === 0;
          ds = bill(ds, day, q, price, pick(3) ? {} : { delivery_costs: 40 });
          if (was) ds = old(ds);
          billed += q; say.push(`${was ? "old " : ""}bill ${q} at ${price}`);
        } else if (what === 4) { ds = must(ds, "scrap", { location: pick(2) ? "P" : "D", product: "FG", qty: n, date: day }); say.push(`scrap ${n}`); }
        else if (what === 5 && ds.movements?.length) { const m = ds.movements[pick(ds.movements.length)]; ds = must(ds, "reverse", { movement: m.id, date: day }); say.push(`reverse ${m.id} (${m.type} ${m.qty})`); }
        else if (what === 6) { ds = must(ds, "ship", { order: "TO1", qty: n, date: day }); moved++; say.push(`send ${n}`); }
        else if (what === 7) { ds = must(ds, "receive", { order: "TO1", qty: n, date: day }); say.push(`arrives ${n}`); }
        else if (what === 8) { ds = goBack(ds, 1 + pick(5), pick(2) === 0, { date: day }); back++; say.push(`back to the supplier ${-ds.movements.at(-1).qty || ds.movements.at(-1).qty}`); }
        else if (what >= 9 && live.length) { const i = live[pick(live.length)]; ds = cancelBill(ds, day, i.id); billed -= i.lines[0].qty; say.push(`cancel ${i.id}`); }
      } catch { continue; }   // refused: nothing happened
    }
    const about = `company ${seed}: ${say.join("; ")}`, without = { ...ds, supplier_invoices: (ds.supplier_invoices ?? []).filter((i: any) => !i.cancelled) };
    cancelledAll += (ds.supplier_invoices ?? []).length - without.supplier_invoices.length;
    for (const account of ["1400", "1410", "2110"]) { const [a, b] = [on(ds, account), on(without, account)]; assert.ok(Math.abs(a - b) <= 0.005, `${account}: ${a}, without the bill ${b}. ${about}`); }
    // (goods that move at an average can leave a paisa or two over; the cancelling adds none)
    const over = (x: any) => books(x).balances.reduce((t, b) => t + b.balance, 0);
    near(over(ds), over(without), `debits less credits, ${about}`);
  }
  assert.ok(cancelledAll > 200 && moved > 100 && back > 50, `${cancelledAll} cancelled, ${moved} moved, ${back} sent back`);
});

test("BOOKS-96 a reversal is booked no earlier than what it reverses", () => {
  // The company's first day is 30 November; 20 at 100 are received on 2 December and taken back. November never had them.
  const nov = "2026-11-30", ds0 = castings(0); ds0.settings.planning_start = nov; ds0.receipts[0].due_date = "2026-12-02";
  const here = must(ds0, "receive", { order: "PO1", qty: 20, date: "2026-12-02" });
  for (const said of [{ date: undefined }, { date: nov }]) {
    const ds = must(here, "reverse", { movement: here.movements.at(-1).id, ...said });
    books(ds);
    assert.equal(ds.movements.at(-1).date, "2026-12-02");
    assert.deepEqual([until(ds, "1400", nov), until(ds, "2110", nov), until(ds, "1400", "2026-12-31")], [0, 0, 0]);
  }
  // a later day that is said stays
  assert.equal(must(here, "reverse", { movement: here.movements.at(-1).id, date: "2026-12-05" }).movements.at(-1).date, "2026-12-05");
});
test("BOOKS-96-RANDOM on no day does a reversal take away what had not come yet", () => {
  let undone = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed), day = (n: number) => new Date(Date.parse("2026-11-26") + n * 864e5).toISOString().slice(0, 10);
    let ds: any = castings(0, 60); ds.settings.planning_start = day(0);
    for (let k = 0; k < 8; k++) {
      const open = ds.receipts.find((r: any) => r.id === "PO1"), back = new Set(ds.movements?.map((m: any) => /^Reversal of (.+)$/.exec(m.note ?? "")?.[1])), live = (ds.movements ?? []).filter((m: any) => m.type === "receipt" && !back.has(m.id));
      if (d.chance(0.6) && open) ds = must(ds, "receive", { order: "PO1", qty: Math.min(open.qty, d.int(1, 15)), date: day(d.int(0, 10)) });
      else if (live.length) { ds = must(ds, "reverse", { movement: d.pick(live as any[]).id, date: d.chance(0.5) ? undefined : day(d.int(0, 10)) }); undone += 1; }
    }
    for (let n = 0; n <= 11; n++) assert.ok(until(ds, "1400", day(n)) >= -0.005, `company ${seed}, ${day(n)}: ${until(ds, "1400", day(n))}`);
    books(ds);
  }
  assert.ok(undone > 200);
});
