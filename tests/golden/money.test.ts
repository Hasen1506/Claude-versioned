// Money and books, worked by hand. Every expected figure comes from the working in its comment.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runFinance, runTower, runWhatIf } from "../../server/engine/analytics.ts";
import { createPurchaseOrders } from "../../server/engine/buying.ts";
import { buildAccountingView, exportAccountingTallyXml } from "../../server/engine/commercial.ts";
import { runPlan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { runPurchasing } from "../../server/engine/planning.ts";
import { base, bom, buy, dem, lp, res, route, std } from "./fixtures.ts";

const START = "2027-01-04";
const near = (a: number | null | undefined, b: number, what = "") => assert.ok(a != null && Math.abs(a - b) <= 0.005, `${what} ${a} is not ${b}`);
const must = (ds: any, action: string, r: object): any => { const x = postActual(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };

// ---------------- the Tally file
const pumps = (o: object = {}) => ({
  settings: { planning_start: START, currency: "INR", company_name: "Asha Pumps", company_tax_id: "24AABCA1111D1Z5", company_region: "Gujarat" },
  locations: [{ id: "NEAR", name: "Near Traders", type: "customer", region: "Gujarat", tax_id: "24AABCT2222E1Z8" }, { id: "FAR", name: "Far Stores", type: "customer", region: "Maharashtra", tax_id: "27AAECW8891M1Z2" }],
  products: [{ id: "P", name: "Pump", base_uom: "EA", hsn_code: "8413" }],
  invoices: [
    { id: "INV-1", kind: "invoice", customer: "NEAR", date: START, due_date: "2027-02-03", tax_split: "cgst_sgst", tax_rate: 0.18, payments: [{ date: "2027-01-06", amount: 100 }], lines: [{ product: "P", qty: 2, price: 100 }] },
    { id: "INV-2", kind: "invoice", customer: "FAR", date: START, due_date: "2027-02-03", tax_split: "igst", tax_rate: 0.18, payments: [], lines: [{ product: "P", qty: 1, price: 100 }] },
  ], ...o,
}) as any;
/** Each voucher of the file: its type, its number, and what goes on each ledger, debit above zero. */
const tally = (ds: any) => [...exportAccountingTallyXml(ds).text.matchAll(/<VOUCHER [\s\S]*?<\/VOUCHER>/g)].map(([v]) => {
  const one = (tag: string, s = v) => s.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? "";
  const lines = [...v.matchAll(/<ALLLEDGERENTRIES\.LIST>[\s\S]*?<\/ALLLEDGERENTRIES\.LIST>/g)].map(([l]) => [one("LEDGERNAME", l), -Number(one("AMOUNT", l))] as const);
  return { type: one("VOUCHERTYPENAME"), number: one("VOUCHERNUMBER"), lines: Object.fromEntries(lines) };
});

test("MONEY-01 in the Tally file a sale is the customer's debt, sales, CGST and SGST, and a payment goes to the bank", () => {
  // INV-1: 2 x 100 = 200, 18 % = 36 in two halves of 18. Near Traders owes 236. 100 of it came in at the bank.
  // INV-2 crosses a state line: 100, IGST 18, owed 118.
  const all = tally(pumps()), of = (type: string, n: string) => all.find((v) => v.type === type && v.number.includes(n));
  assert.deepEqual(of("Sales", "INV-1")!.lines, { "Near Traders": 236, "Sales Revenue": -200, "Output CGST": -18, "Output SGST": -18 });
  assert.deepEqual(of("Sales", "INV-2")!.lines, { "Far Stores": 118, "Sales Revenue": -100, "Output IGST": -18 });
  const receipt = all.find((v) => v.type === "Receipt")!.lines;
  assert.equal(receipt["Near Traders"], -100);
  assert.deepEqual(Object.entries(receipt).filter(([k]) => k !== "Near Traders").map(([, x]) => x), [100], "one bank ledger");
  for (const v of all) near(Object.values(v.lines).reduce((a, b) => a + b, 0), 0, v.number);
});

// ---------------- what was booked stays booked
test("MONEY-02 a purchase price changed today leaves the opening stock and what was sold where they were", () => {
  // 100 bought at 40 lie in the plant: opening equity 4,000. 30 are sold: cost of sales 30 x 40 = 1,200, stock 2,800.
  // Then the price goes to 44. Nothing moved, so past months stay: 4,000 and 1,200. Moving average keeps the stock at 2,800.
  const at = (price: number, ds: any) => ({ ...ds, products: [{ id: "FG", type: "FG", price: 100, standard_cost: price }], location_products: ds.location_products.map((l: any) => ({ ...l, unit_cost: price })), purchasing_sources: [buy({ price })] });
  const before = at(40, base({ location_products: [lp({ on_hand: 100 })], purchasing_sources: [buy()], demand: [dem(30, "2027-01-05", { id: "SO1", location: "C" })], lanes: [{ id: "PC", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: 1 }] }] }));
  const sold = must(before, "deliver", { order: "SO1", ship_from: "P", qty: 30 });
  const books = (ds: any) => { const v = buildAccountingView(ds); assert.deepEqual(v.checks.filter((c) => !c.ok), []); return ["3100", "1400", "5100"].map((a) => v.balances.find((b) => b.account === a)?.balance ?? 0); };
  assert.deepEqual(books(sold), [-4000, 2800, 1200]);
  assert.deepEqual(books(at(44, sold)), [-4000, 2800, 1200]);
});

test("MONEY-03 the books of a period list its vouchers alone, with balances as at its end", () => {
  // January: 200 sold, February: 300 sold, both without tax. February alone: sales 300; owed at its end 500, in January 200.
  const inv = (id: string, date: string, qty: number) => ({ id, kind: "invoice", customer: "NEAR", date, due_date: date, tax_split: "cgst_sgst", tax_rate: 0, payments: [], lines: [{ product: "P", qty, price: 100 }] });
  const ds = pumps({ invoices: [inv("JAN", "2027-01-10", 2), inv("FEB", "2027-02-10", 3)] });
  const see = (from?: string, to?: string) => { const v = (buildAccountingView as any)(ds, from, to), b = (a: string) => v.balances.find((x: any) => x.account === a); return [v.vouchers.length, b("4100")?.credit ?? 0, b("1200")?.balance ?? 0]; };
  assert.deepEqual(see(), [2, 500, 500]);
  assert.deepEqual(see("2027-02-01", "2027-02-28"), [1, 300, 500]);
  assert.deepEqual(see("2027-01-01", "2027-01-31"), [1, 200, 200]);
});

// ---------------- making the plan's orders firm
test("MONEY-04 a suggested run made firm costs the same cash in the same week", () => {
  // 10 FG at one hour each on a machine of 100 an hour: 1,000, whether suggested or firm.
  const ds = bom({}, route(), { resources: [res()], demand: [dem(10, "2027-01-22")] });
  ds.production_sources[0].components = [];
  const run = runPlan(ds).orders.find((o) => o.kind === "make")!;
  const made = (d: any) => runFinance(d).cash!.weeks.filter((w) => w.by.production).map((w) => [w.start, w.by.production]);
  const start = runPlan(ds).orders[0].start_date!;
  assert.equal(made(ds).reduce((t, [, x]) => t + Number(x), 0), -1000);
  const firm = { ...ds, receipts: [{ id: "MO-1", kind: "production", location: "P", product: "FG", qty: 10, source: "MK", start_date: start, due_date: run.projected_available_date, firm: true }] };
  assert.deepEqual(runPlan(firm).orders, []);
  assert.deepEqual(made(firm), made(ds));
});

test("MONEY-05 creating the suggested purchase orders leaves the money at risk as it was", () => {
  // 10 wanted on Friday 8 January at 100, seven days' lead time: they come on the 11th, 1,000 of sales at risk.
  // 50 more wanted on the 22nd come with them, as the supplier sells no fewer than 60: in time. Ordering what the plan suggests
  // makes nothing later, so it is still 1,000, not the 6,000 the whole order feeds.
  const ds = std({ purchasing_sources: [buy({ price: 60, moq: 60 })], demand: [dem(10, "2027-01-08", { id: "A" }), dem(50, "2027-01-22", { id: "B" })] });
  near(runTower(ds).money_at_risk, 1000, "before");
  const asks = runPurchasing(ds).requisitions.map((r) => ({ requisition_id: r.id }));
  const made = createPurchaseOrders(ds, asks as never, START).dataset!;
  assert.deepEqual(made.receipts!.map((r) => r.qty), [60]);
  near(runTower(made).money_at_risk, 1000, "after");
});

test("MONEY-06 an hour of overtime adds what it costs above a normal hour", () => {
  // 52 hours of work for Friday evening, 5 days of 8 hours: 40 normal, 12 overtime. All 52 are charged at 1,000 = 52,000,
  // and the 12 cost 500 more each: 12 x (1,500 - 1,000) = 6,000, not 12 x 1,500 = 18,000.
  const ds = base({ settings: { capacity_constrained: true, capacity_overtime: true, horizon_days: 14 }, location_products: [lp()], demand: [dem(52, "2027-01-09")],
    resources: [res({ cost_per_hour: 1000, overtime_cost_per_hour: 1500, overtime_hours_per_day: 4 })], production_sources: [route({ lead_time_days: 5 })] });
  const run = runPlan(ds).orders.filter((o) => o.kind === "make"), sum = (f: (o: any) => number) => run.reduce((t, o) => t + f(o), 0);
  near(sum((o) => Object.values(o.overtime_hours as Record<string, number>).reduce((a, b) => a + b, 0)), 12, "hours");
  near(sum((o) => o.costs.production), 52000, "normal");
  near(sum((o) => o.costs.overtime), 6000, "overtime");
});

test("MONEY-07 a what-if that costs more and serves less has no price per point gained", () => {
  // 10 wanted on the 11th, 90 on the 25th, in 7 days at 10. In 14 days at 20 the 10 come late: less service, more money.
  const with_ = (o: object) => std({ demand: [dem(10, "2027-01-11"), dem(90, "2027-01-25")], purchasing_sources: [buy(o)] });
  const good = with_({}), bad = with_({ lead_time_days: 14, price: 20 });
  const step = (from: any, to: any) => runWhatIf(from, [{ label: "a", chips: [] }, { label: "b", chips: [], dataset: to }]).scenarios[1];
  const worse = step(good, bad), better = step(bad, good);
  assert.ok(worse.service_delta! < 0 && worse.cost_delta! > 0, `${worse.service_delta} ${worse.cost_delta}`);
  assert.equal(worse.cost_per_service_point, null);
  assert.equal(better.cost_per_service_point, null);   // the other way round is better at both: no price either
});

test("MONEY-09 today can be posted at 1 AM in India, tomorrow can't", (t) => {
  // 1:00 on 20 January in Pune is 19:30 on the 19th in London (India is 5:30 ahead). The plan started on the 4th, so its
  // first week ended on the 10th: only today's own date decides. The 20th has begun, the 21st has not.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-19T19:30:00Z") });
  const at = (timezone: string | undefined, date: string) => postActual(std({ settings: { ...std({}).settings, ...(timezone ? { timezone } : {}) }, location_products: [lp({ on_hand: 100 })] }),
    { action: "count", date, location: "P", product: "FG", qty: 60 } as never).report.ok;
  assert.deepEqual(["2027-01-20", "2027-01-21"].map((d) => at("Asia/Kolkata", d)), [true, false]);
  // a company that never said where it is: the 20th has begun somewhere, the 21st nowhere
  assert.deepEqual(["2027-01-20", "2027-01-21"].map((d) => at(undefined, d)), [true, false]);
  // in London it is still the 19th
  assert.deepEqual(["2027-01-19", "2027-01-20"].map((d) => at("Europe/London", d)), [true, false]);
});

test("MONEY-08 stock can't be counted, received or issued on a day still to come", () => {
  const ds = std({ location_products: [lp({ on_hand: 100 })] });
  for (const [action, r] of [["count", { location: "P", product: "FG", qty: 60 }], ["scrap", { location: "P", product: "FG", qty: 5 }]] as const) {
    const x = postActual(ds, { action, date: "2099-12-31", ...r } as never);
    assert.equal(x.report.ok, false, `${action} was accepted`);
    assert.equal(x.dataset, null);
    assert.match(x.report.message, /still to come/);
  }
  assert.equal(must(ds, "count", { location: "P", product: "FG", qty: 60 }).location_products[0].on_hand, 60);
});

test("MONEY-32 every voucher of the Tally file has a number of its own, the same in a month's file as in the whole one", () => {
  // INV-1 is paid twice under one reference, once in January and once in February: a sale, two receipts, and INV-2's sale, so 4 numbers.
  // A dispatch straight to the customer (5 at 60) is reversed the next day: 2 more vouchers, 2 more numbers.
  const [one, two] = pumps().invoices, paid = { ...one, payments: [{ date: "2027-01-06", amount: 100, reference: "UTR7" }, { date: "2027-02-06", amount: 36, reference: "utr7" }] };
  const ds = pumps({ invoices: [paid, two], locations: [...pumps().locations, { id: "MAK", name: "Maker", type: "supplier" }],
    third_party_orders: [{ id: "TP-1", supplier: "MAK", customer: "FAR", product: "P", qty: 5, price: 100, cost: 60, currency: "INR", order_date: START, wanted: START, sent_on: START, shipments: [{ date: START, qty: 5, reversed_on: "2027-01-05" }] }] });
  const all = tally(ds);
  assert.equal(all.length, 6);
  assert.equal(new Set(all.map((v) => v.number.toUpperCase())).size, 6, all.map((v) => v.number).join(", "));
  const february = [...exportAccountingTallyXml(ds, "2027-02-01", "2027-02-28").text.matchAll(/<VOUCHERNUMBER>([^<]*)</g)].map((m) => m[1]);
  assert.equal(february.length, 1);
  assert.ok(all.some((v) => v.number === february[0] && v.lines["Near Traders"] === -36), "February's receipt has the number it has in the whole file");
});

test("MONEY-31 a run that made more than it was asked for says so, and undone it asks for no more than before", () => {
  // 20 asked for, 28 made: 28 in stock and on the closed order. Undone: 0 in stock and 20 to make, not 28.
  const ds = base({ location_products: [lp({ on_hand: 0 })], receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 20, due_date: START }] }) as any;
  const made = must(ds, "receive", { order: "WO-1", qty: 28 }), stock = (d: any) => d.location_products.find((l: any) => l.location === "P" && l.product === "FG").on_hand;
  assert.deepEqual([stock(made), made.closed_orders[0].ordered_qty, made.closed_orders[0].delivered_qty], [28, 20, 28]);
  const undone = must(made, "reverse", { movement: made.movements.find((m: any) => m.type === "receipt").id });
  assert.deepEqual([stock(undone), undone.receipts[0].qty], [0, 20]);
});
