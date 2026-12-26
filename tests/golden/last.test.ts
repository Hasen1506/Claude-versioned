// The last small ones of the final list, each worked by hand, then the same rule over random companies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runFinance } from "../../server/engine/analytics.ts";
import { purchasingAction } from "../../server/engine/buying.ts";
import { buildAccountingView } from "../../server/engine/commercial.ts";
import { runPlan } from "../../server/engine/core.ts";
import { postActual, rollForward } from "../../server/engine/execution.ts";
import { keepPast } from "../../server/engine/keepPast.ts";
import { pastMoves, withStamps } from "../../server/engine/posted.ts";
import { buildQmView, createQmLot, recordQmDecision } from "../../server/engine/quality.ts";
import { salesAction } from "../../server/engine/selling.ts";
import { runTower } from "../../server/engine/tower.ts";
import { base, buy, dem, lp } from "./fixtures.ts";
import { dice } from "./random.ts";

const START = "2027-01-04";
/** Posted on its day, with the plan's week moved on to it when it is later. */
const must = (was: any, action: string, r: { date?: string } & Record<string, unknown>): any => { const ds = r.date && r.date > was.settings.planning_start ? at(was, r.date) : was, x = postActual(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
const at = (ds: any, day: string) => ({ ...ds, settings: { ...ds.settings, planning_start: day } });
const kpi = (ds: any, id: string) => runTower(ds).kpis.find((k) => k.id === id)!;

const promise = (order: string, date: string, qty: number) => ({ order, ship_from: "P", ship_date: date, date, qty, method: "atp" });
const shop = (demand: any[], confirmations: any[]): any => base({ locations: [{ id: "P", type: "plant" }, { id: "C", type: "customer" }],
  products: [{ id: "FG", type: "FG", price: 300, standard_cost: 100 }], location_products: [lp({ on_hand: 5000, unit_cost: 100 })],
  lanes: [{ id: "L", from: "P", to: "C", lead_time_days: 0, mode: "road" }], demand, confirmations });

test("LAST-97 a delivery is measured against the day that was confirmed", () => {
  // SO1 wants 10 on the 8th; 4 were confirmed for the 8th and 6 for the 12th. 4 left on the 7th and 6 on the 11th: later than asked, as confirmed.
  // SO2 wants 10 on the 8th, confirmed for the 8th, and left on the 11th: late both ways. SO3 was never confirmed.
  // By the confirmed date 1 of 2, by the date asked for 1 of 3 (SO3); 4 + 10 of 20 were confirmed for the day asked.
  let ds = shop(["SO1", "SO2", "SO3"].map((id) => dem(10, "2027-01-08", { id, location: "C" })), [promise("SO1", "2027-01-08", 4), promise("SO1", "2027-01-12", 6), promise("SO2", "2027-01-08", 10)]);
  ds = must(ds, "deliver", { order: "SO1", ship_from: "P", qty: 4, date: "2027-01-07" });
  ds = must(ds, "deliver", { order: "SO3", ship_from: "P", qty: 10, date: "2027-01-07" });
  for (const id of ["SO1", "SO2"]) ds = must(ds, "deliver", { order: id, ship_from: "P", qty: id === "SO1" ? 6 : 10, date: "2027-01-11" });
  const now = at(ds, "2027-01-14"), of = (id: string) => { const k = kpi(now, id); return [k.numerator, k.denominator]; };
  assert.deepEqual([of("otif_confirmed"), of("otif_requested"), of("confirmation_rate")], [[1, 2], [1, 3], [14, 20]]);
  // SO2's delivery taken back and posted again: it had been confirmed for the 8th, and still was.
  const sale = ds.movements.find((m: any) => m.reference === "SO2" && m.type === "sale").id;
  const again = must(must(ds, "reverse", { movement: sale, date: "2027-01-12" }), "deliver", { order: "SO2", ship_from: "P", qty: 10, date: "2027-01-12" });
  const k = kpi(at(again, "2027-01-14"), "otif_confirmed");
  assert.deepEqual([k.numerator, k.denominator], [1, 2]);
});

test("LAST-97-RANDOM however an order leaves, it is on time when the last of it is there by the last day confirmed", () => {
  let good = 0, all = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), day = (n: number) => new Date(Date.parse(START) + n * 864e5).toISOString().slice(0, 10), orders: any[] = [], said: any[] = [];
    let want = 0, count = 0;
    const steps: [number, string, number][] = [];
    for (let k = 1; k <= d.int(1, 5); k++) {
      const parts = Array.from({ length: d.int(0, 3) }, () => [d.int(1, 9), d.int(2, 20)] as const), id = `S${k}`, qty = parts.reduce((t, p) => t + p[1], 0) || 10;
      orders.push(dem(qty, day(d.int(1, 9)), { id, location: "C" }));
      for (const [n, q] of parts) said.push(promise(id, day(n), q));
      let left = qty, last = 0;
      while (left > 0) { const q = Math.min(left, d.int(1, 25)), on = d.int(0, 12); steps.push([on, id, q]); left -= q; last = Math.max(last, on); }
      if (parts.length) { count += 1; if (last <= Math.max(...parts.map((p) => p[0]))) want += 1; }
    }
    let ds = shop(orders, said);
    for (const [on, order, qty] of steps.sort((a, b) => a[0] - b[0])) ds = must(ds, "deliver", { order, ship_from: "P", qty, date: day(on) });
    const got = kpi(at(ds, day(14)), "otif_confirmed");
    assert.deepEqual([got.numerator ?? 0, got.denominator ?? 0], [want, count], `company ${seed}`);
    good += want; all += count;
  }
  assert.ok(good > 40 && all - good > 40);
});

// ------------------------------------------------------------------------------------------------ 107 and 123
const near = (a: number | null | undefined, b: number, what = "") => assert.ok(a != null && Math.abs(a - b) <= 0.01, `${what} ${a} is not ${b}`);
const buying = (ds: any, action: string, r: object): any => { const x = purchasingAction(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
const selling = (ds: any, action: string, r: object): any => { const x = salesAction(ds, { action, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
const view = (ds: any) => { const v = buildAccountingView(ds); assert.deepEqual(v.checks.filter((c) => !c.ok), []); return v; };
const on = (ds: any, account: string) => view(ds).balances.find((b) => b.account === account)?.balance ?? 0;
const cash = (ds: any, kinds: string[]) => runFinance(ds).cash!.weeks.reduce((t, w) => t + kinds.reduce((s, k) => s + ((w.by as Record<string, number>)[k] ?? 0), 0), 0);
const OUT = ["purchase_orders", "to_invoice", "supplier_invoices", "planned_buying"], IN = ["orders", "to_bill", "invoices"];
/** 20 castings at 100 from a supplier paid at once, with `stock` here at 100 already. */
const castings = (stock = 0, qty = 20, o: any = {}): any => base({
  products: [{ id: "FG", name: "Casting", type: "FG", price: 300, standard_cost: 100 }], location_products: [lp({ on_hand: stock, unit_cost: 100 })],
  purchasing_sources: [buy({ price: 100 })], vendors: [{ supplier: "SUP", payment_terms_days: 0 }],
  receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty, due_date: "2027-01-08", price: 100 }], ...o,
});

test("LAST-107 tax is in the cash from the order on, as it is in the bill", () => {
  // Bought: 20 at 100 and 18 % is 2,360, whether they are to come, here or billed. Half here: 1,180 and 1,180.
  const ds = castings(0, 20, { vendors: [{ supplier: "SUP", payment_terms_days: 0, tax_rate: 0.18 }] }), got = must(ds, "receive", { order: "PO1", qty: 20, date: START });
  for (const x of [ds, must(ds, "receive", { order: "PO1", qty: 10, date: START }), got, buying(got, "enter_invoice", { lines: [{ id: "PO1", qty: 20, price: 100 }] })]) near(cash(x, OUT), -2360);
  // Sold: 10 at 300 and 5 % is 3,150, open, delivered or billed; the customer pays 7 days later.
  const sale = { ...shop([dem(10, "2027-01-08", { id: "SO1", location: "C" })], []), sales: { tax_rate: 0.05 }, customers: [{ customer: "C", payment_terms: "net 7" }] }, sent = must(sale, "deliver", { order: "SO1", ship_from: "P", qty: 10, date: START });
  const billed = selling(sent, "create_invoices", {});
  for (const x of [sale, sent, billed]) near(cash(x, IN), 3150);
});
test("LAST-107-RANDOM ordering, receiving and billing move no cash, whatever the tax", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const d = dice(seed), rate = d.pick([0, 0.05, 0.18]), qty = d.int(2, 40), price = d.int(1, 30) * 10, some = d.int(1, qty);
    const ds = castings(0, qty, { vendors: [{ supplier: "SUP", payment_terms_days: 0, tax_rate: rate }], purchasing_sources: [buy({ price })] }); ds.receipts[0].price = price;
    const want = -qty * price * (1 + rate), got = must(ds, "receive", { order: "PO1", qty: some, date: START });
    for (const x of [ds, got, buying(got, "enter_invoice", { lines: [{ id: "PO1", qty: some, price }] })]) near(cash(x, OUT), want, `company ${seed}`);
  }
});

test("LAST-107 goods held out of stock go back on the order they came on, and its credit is waited for", () => {
  // 20 at 100 came on PO1 and 5 of them are held for a check: 5 go back, 500 less is owed for goods not billed: 1,500.
  const got = must(castings(), "receive", { order: "PO1", qty: 20, date: START });
  const held = createQmLot(got, { location: "P", product: "FG", qty: 5, origin: "stock_audit" } as never), lot = held.lot!.id;
  assert.deepEqual(buildQmView(held.dataset).lots[0].return_orders, ["PO1"]);
  const r = recordQmDecision(held.dataset, { lot_id: lot, return_qty: 5, defect_code: "OTHER", date: START } as never);
  assert.ok(r.ok, r.message);
  assert.deepEqual((r.dataset as any).supplier_returns.map((x: any) => [x.order, x.qty, x.credit_memo]), [["PO1", 5, null]]);
  near(on(r.dataset, "2110"), -1500); near(on(r.dataset, "1400"), 1500);
  // from two orders it is asked; and goods that came on none go back without one
  const two = structuredClone(got); two.receipts.push({ id: "PO2", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 20, due_date: "2027-01-08", price: 100 });
  const both = createQmLot(must(two, "receive", { order: "PO2", qty: 20, date: START }), { location: "P", product: "FG", qty: 5, origin: "stock_audit" } as never), ask = (o: object) => recordQmDecision(both.dataset, { lot_id: both.lot!.id, return_qty: 5, date: START, ...o } as never);
  assert.match(ask({}).message, /say on which order/);
  assert.deepEqual((ask({ return_order: "PO1" }).dataset as any).supplier_returns.map((x: any) => x.order), ["PO1"]);
  assert.equal((ask({ return_order: "" }).dataset as any).supplier_returns?.length ?? 0, 0);
});

test("LAST-123 goods received before there was a rate take the first one, and no later one", () => {
  // 20 at 10 dollars come with no rate. The rate is entered as 84: 16,800. Next month it is 90: still 16,800.
  const ds = castings(0, 20, { purchasing_sources: [buy({ price: 10, currency: "USD" })] }); ds.receipts[0].price = 10;
  const rate = (was: any, USD: number) => { const next = { ...was, settings: { ...was.settings, fx_rates: { USD } } }; return pastMoves(was, next) ? withStamps(next, keepPast(was)) : next; };
  const got = must(ds, "receive", { order: "PO1", qty: 20, date: START }), old = structuredClone(got); old.movements[0].unit_cost = 10;   // as an earlier version wrote it down
  for (const was of [got, old]) {
    near(on(rate(was, 84), "1400"), 16800);
    near(on(rate(rate(was, 84), 90), "1400"), 16800);
    near(on(rate(rate(rate(was, 84), 90), 70), "2110"), -16800);
  }
});
test("LAST-123-RANDOM what goods are worth is settled by the first rate, whatever the rate does and whatever comes later", () => {
  for (let seed = 1; seed <= 80; seed++) {
    const d = dice(seed), price = d.int(1, 9), qty = d.int(4, 40), rates = Array.from({ length: 4 }, () => d.pick([60, 84, 90, 0.5, 1.1]));
    let ds = castings(0, qty, { purchasing_sources: [buy({ price, currency: "USD" })] }), left = qty, want = 0, waiting = 0, now = 0;
    if (d.chance(0.5)) { ds.products[0].standard_cost = undefined; delete ds.location_products[0].unit_cost; }
    ds.receipts[0].price = price;
    for (const r of rates) {
      const n = d.int(1, left);
      if (left > 1 && d.chance(0.7)) { ds = must(ds, "receive", { order: "PO1", qty: n, date: START }); left -= n; if (now) want += n * price * now; else waiting += n; }
      const next = { ...ds, settings: { ...ds.settings, fx_rates: { USD: r } } };
      ds = pastMoves(ds, next) ? withStamps(next, keepPast(ds)) : next;
      if (!now) want += waiting * price * r;
      now = r;
      near(on(ds, "1400"), want, `company ${seed}`);
    }
  }
});

test("LAST-123 a customer's return taken back leaves its first voucher as it was", () => {
  // 10 sold at a cost of 100 each; 4 come back on the 5th: 400 off the cost of sales. Reversed on the 6th, the 5th still says 400 off the cost of sales.
  let ds = must(shop([dem(10, "2027-01-08", { id: "SO1", location: "C" })], []), "deliver", { order: "SO1", ship_from: "P", qty: 10, date: START });
  ds = selling(ds, "create_return", { customer: "C", product: "FG", qty: 4, order: "SO1", stock_type: "unrestricted" });
  ds = selling(ds, "receive_return", { id: ds.returns[0].id, date: "2027-01-05" });
  const id = ds.returns[0].movements[0], voucher = (x: any) => view(x).vouchers.filter((j: any) => j.document === id).flatMap((j) => j.lines.map((l) => [j.type, l.account, l.debit, l.credit]));
  const was = voucher(ds); assert.ok(was.some((l) => l[1] === "5100" && l[3] === 400));
  const back = must(ds, "reverse", { movement: id, date: "2027-01-06" });
  assert.deepEqual(voucher(back), was);
  near(on(back, "5100"), 1000); near(on(back, "5240"), 0);
});

test("LAST-123 a replacement closed early is not paid for", () => {
  // 20 at 100 came and 5 went back to be replaced. 3 come, and that is final: 18 are here, 1,800 to pay. Billed for 20: 200 are to be credited.
  const back = buying(must(castings(), "receive", { order: "PO1", qty: 20, date: START }), "return_goods", { lines: [{ id: "PO1", qty: 5 }], stock_type: "unrestricted", replace: true, note: "cracked" });
  near(cash(back, OUT), -2000);
  near(cash(must(back, "receive", { order: "PO1", qty: 3, final: true, date: START }), OUT), -1800);
  const billed = must(buying(back, "enter_invoice", { tax: 0, lines: [{ id: "PO1", qty: 20, price: 100 }] }), "receive", { order: "PO1", qty: 3, final: true, date: START });
  near(cash(billed, OUT), -1800);
});
test("LAST-123-RANDOM a closed order is paid for what is here, however much was sent back to be replaced", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const d = dice(seed), qty = d.int(4, 40), first = d.int(2, qty), gone = d.int(1, first), open = qty - first + gone, more = d.int(1, open);
    const ds = must(buying(must(castings(0, qty), "receive", { order: "PO1", qty: first, date: START }), "return_goods", { lines: [{ id: "PO1", qty: gone }], stock_type: "unrestricted", replace: true, note: "cracked" }), "receive", { order: "PO1", qty: more, final: true, date: START });
    near(cash(ds, OUT), -(first - gone + more) * 100, `company ${seed}`);
  }
});

test("LAST-123 a plan put back to an earlier day says what the forecast gets back", () => {
  // A week of 40 from the 4th; two days on, 3 of its 5 working days are left: 24. Back to the 4th it is 40 again, and that is said.
  const ds = base({ demand: [{ ...dem(40, START, { kind: "forecast" }), period_days: 7 }] }) as any, later = rollForward(ds, "2027-01-06").dataset as any;
  near(later.demand[0].qty, 24);
  const back = rollForward(later, START);
  near((back.dataset as any).demand[0].qty, 40);
  assert.equal(back.report.forecast_regrown, 1);
});

test("LAST-123 a plan says in words why there is no economic order quantity", () => {
  const ds = base({ location_products: [lp({ lot_sizing: { policy: "EOQ" } })], purchasing_sources: [buy({ ordering_cost: 0 })], demand: [dem(10, "2027-02-01")] });
  const said = runPlan(ds as never).exceptions.filter((e) => e.code === "EOQ_FALLBACK").map((e) => e.message);
  assert.ok(said.length && said.every((m) => !/undefined|null|NaN/.test(m) && /ordering cost/.test(m)), said.join());
});
