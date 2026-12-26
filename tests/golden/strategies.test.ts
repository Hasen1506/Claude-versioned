// One small company under each of the five planning strategies, from the forecast to the goods sold, worked by hand.
//
// Plant P sells desk lamps to Kumar Stores (K), a day away. A lamp is 1 base and 1 shade, 0.1 h on the line; a base is 2 kg of
// steel, 0.05 h on the press. Shades (50) and steel (10) come in 7 days; an hour of either machine is 100.
// A base costs 2 x 10 + 0.05 x 100 = 25 and a lamp 25 + 50 + 0.1 x 100 = 85.
// In stock: 100 lamps, 50 bases, 120 shades, 300 kg of steel. Sold so far: 100 a week, every week, so the forecast is 100 a week,
// 800 over the eight weeks planned. Two orders: 60 for Fri 8 Jan (week 1) and 350 for Wed 27 Jan (week 4). An order uses up the
// forecast of up to 7 days before and after it.
import assert from "node:assert/strict";
import test from "node:test";
import { addDays, computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { postActual, rollForward } from "../../server/engine/execution.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { releaseForecast, runForecast } from "../../server/engine/planning.ts";
import { runAccounting, runValuation } from "../../server/engine/analytics.ts";
import { purchasingAction } from "../../server/engine/buying.ts";
import { salesAction } from "../../server/engine/selling.ts";

const START = "2027-01-04", MADE = ["LAMP", "BASE"], ALL = ["LAMP", "BASE", "SHADE", "STEEL"];
type Strategy = "MTS" | "MTS_CONSUME" | "MTO" | "ATO" | "ASSEMBLY";

function lampWorks(strategy: Strategy): any {
  const parts = strategy === "ASSEMBLY"; // the forecast is of bases, the lamps are made to order
  const buy = (product: string, price: number) => ({ id: "BUY-" + product, supplier: "SUP", location: "P", product, lead_time_days: 7, price });
  const lp = (product: string, on_hand: number, own?: string) => ({ location: "P", product, on_hand, lot_sizing: { policy: "L4L" }, ...(own ? { strategy: own } : {}) });
  const machine = (id: string) => ({ id, location: "P", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true, cost_per_hour: 100 });
  const order = (id: string, date: string, qty: number) => ({ id, kind: "sales_order", location: "K", product: "LAMP", date, qty, price: 200 });
  return {
    settings: { company_name: "Lamp works", currency: "INR", planning_start: START, horizon_days: 56, bucket: "week", default_lot_policy: "L4L" },
    locations: [{ id: "P", type: "plant" }, { id: "SUP", type: "supplier" }, { id: "K", name: "Kumar Stores", type: "customer" }],
    products: [{ id: "LAMP", type: "FG", uom: "EA", price: 200 }, { id: "BASE", type: "SFG", uom: "EA" }, { id: "SHADE", type: "RM", uom: "EA" }, { id: "STEEL", type: "RM", uom: "KG" }],
    location_products: [lp("LAMP", 100, parts ? "MTO" : strategy), lp("BASE", 50, parts ? "ASSEMBLY" : undefined), lp("SHADE", 120), lp("STEEL", 300)],
    resources: [machine("PRESS"), machine("LINE")],
    production_sources: [
      { id: "MAKE-BASE", location: "P", product: "BASE", components: [{ product: "STEEL", qty: 2 }], operations: [{ seq: 10, resource: "PRESS", run_hours_per_unit: 0.05 }] },
      { id: "MAKE-LAMP", location: "P", product: "LAMP", components: [{ product: "BASE", qty: 1 }, { product: "SHADE", qty: 1 }], operations: [{ seq: 10, resource: "LINE", run_hours_per_unit: 0.1 }] }],
    purchasing_sources: [buy("SHADE", 50), buy("STEEL", 10)],
    lanes: [{ id: "P-K", origin: "P", destination: "K", modes: [{ mode: "truck_ftl", transit_days: 1 }] }],
    history: Array.from({ length: 52 }, (_, i) => ({ location: parts ? "P" : "K", product: parts ? "BASE" : "LAMP", date: addDays(START, 7 * (i - 52)), qty: 100, period_days: 7 })),
    demand: [order("SO-1", "2027-01-08", 60), order("SO-2", "2027-01-27", 350)], receipts: [],
  };
}
const released = (s: Strategy): any => releaseForecast(lampWorks(s)).dataset;
const planned = (ds: any, product: string): number => Math.round(1000 * runPlan(ds).orders.filter((o) => o.kind !== "transfer" && o.product === product).reduce((t, o) => t + o.qty, 0)) / 1000;
const stock = (ds: any, p: string): number => ds.location_products.find((l: any) => l.product === p).on_hand;
function must<R extends { dataset?: any; report?: any }>(r: R): any { assert.ok(r.dataset, r.report?.message ?? JSON.stringify(r.report)); return r.dataset; }

// lamps wanted -> lamps, bases to make; shades, kg of steel to buy
const WORKED: Record<Strategy, [number, number, number, number]> = {
  // the forecast alone: 800. 800 - 100 = 700 lamps; 700 - 50 = 650 bases; 700 - 120 = 580 shades; 1,300 - 300 = 1,000 kg
  MTS: [700, 650, 580, 1000],
  // 60 out of week 1. 350 takes week 4 (100), week 3 (100) and week 5 (100); 50 of it was not forecast. 800 - 360 + 410 = 850
  // 850 - 100 = 750 lamps; 750 - 50 = 700 bases; 750 - 120 = 630 shades; 1,400 - 300 = 1,100 kg
  MTS_CONSUME: [750, 700, 630, 1100],
  // the orders alone: 410. 310 lamps; 260 bases; 190 shades; 520 - 300 = 220 kg
  MTO: [310, 260, 190, 220],
  // parts as for the forecast and the orders together, 850: the same totals, but the lamps for the forecast wait
  ATO: [750, 700, 630, 1100],
  // lamps for the orders alone, 310, on 20 to 25 Jan. They take 300 of the forecast of 800 bases (weeks 3, 2 and 4); 10 were not forecast
  // 800 - 300 + 310 - 50 = 760 bases; 310 - 120 = 190 shades; 1,520 - 300 = 1,220 kg
  ASSEMBLY: [310, 760, 190, 1220],
};
for (const [s, want] of Object.entries(WORKED) as [Strategy, number[]][]) {
  test(`CHAIN-${s} what to make and buy, from the forecast through every level`, () => {
    const fc = runForecast(lampWorks(s)).series[0];
    assert.deepEqual(fc.forecast.map((p) => p.released_qty), Array(8).fill(100));
    const ds = released(s);
    assert.deepEqual(ALL.map((p) => planned(ds, p)), want);
    // hours: 0.1 a lamp and 0.05 a base
    const hours = (id: string) => runPlan(ds).resources.find((r) => r.resource === id)!.buckets.reduce((t, b) => t + b.load_hours, 0);
    assert.ok(Math.abs(hours("LINE") - want[0] * 0.1) < 0.05 && Math.abs(hours("PRESS") - want[1] * 0.05) < 0.05, `${hours("LINE")} and ${hours("PRESS")} h`);
  });

  test(`CHAIN-${s}-MONTH four weeks of buying, making, selling and closing the week leave the stock and the books right`, () => {
    let ds = released(s), sold = 0;
    const mine: Record<string, number> = { LAMP: 100, BASE: 50, SHADE: 120, STEEL: 300 }; // kept here by hand, not by the app
    let owed = 0;
    for (let w = 0; w < 4; w++) {
      const monday = addDays(START, 7 * w), sunday = addDays(monday, 6), firm = firmOrders(ds, { within_days: 6 });
      ds = firm.dataset ?? ds;
      for (const po of ds.purchase_orders ?? []) if (!po.sent_on) ds = must(purchasingAction(ds, { action: "send", po: po.id, date: monday } as never));
      const rank = ["purchase", "BASE", "LAMP"], turn = (r: any) => rank.indexOf(r.kind === "purchase" ? r.kind : r.product);
      const day = (d: string) => (d < monday ? monday : d);
      const work = [...ds.receipts.filter((r: any) => r.due_date <= sunday).map((r: any) => ({ on: day(r.due_date), turn: turn(r), r })),
        ...ds.demand.filter((d: any) => d.kind === "sales_order" && addDays(d.date, -1) <= sunday).map((so: any) => ({ on: day(addDays(so.date, -1)), turn: 9, so }))]
        .sort((a, b) => a.on.localeCompare(b.on) || a.turn - b.turn);
      for (const { on, r, so } of work as any[]) {
        if (so) {
          const qty = Math.min(so.qty, mine.LAMP);
          ds = must(salesAction(ds, { action: "issue", order: so.id, qty, date: on } as never));
          mine.LAMP -= qty; sold += qty;
          continue;
        }
        ds = must(postActual(ds, { action: "receive", order: r.id, qty: r.qty, date: on } as never));
        mine[r.product] += r.qty;
        if (r.product === "LAMP") { mine.BASE -= r.qty; mine.SHADE -= r.qty; }
        if (r.product === "BASE") mine.STEEL -= 2 * r.qty;
        if (r.kind === "purchase") owed += r.qty * (r.product === "SHADE" ? 50 : 10);
      }
      assert.deepEqual(ALL.map((p) => stock(ds, p)), ALL.map((p) => mine[p]), `stock after week ${w + 1}`);
      ds = rollForward(ds, addDays(monday, 7)).dataset;
    }
    // what is made for the stock alone can't fill an order nobody planned for: 60 + 140, the rest of the 350 waits
    assert.equal(sold, s === "MTS" ? 200 : 410);
    const bill = must(salesAction(ds, { action: "create_invoices", date: "2027-02-01" } as never));
    const v = runValuation(bill), books = runAccounting(bill, START, "2027-02-28"), at = (name: RegExp) => books.balances.filter((b) => name.test(b.name)).reduce((t, b) => t + b.balance, 0);
    const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 0.01, `${what}: ${a}, by hand ${b}`);
    near(v.total_value, mine.LAMP * 85 + mine.BASE * 25 + mine.SHADE * 50 + mine.STEEL * 10, "stock value");
    near(v.cost_of_sales, sold * 85, "cost of what was sold");
    near(at(/^Sales Revenue/), -200 * sold, "sales");
    near(at(/^GR\/IR/), -owed, "goods received, not invoiced");
    assert.ok(books.checks.every((c) => c.ok), JSON.stringify(books.checks));
  });
}

// ------------------------------------------------------------------ what the walk through the chain found
test("CHAIN-ATO-WAITS lamps for a customer's forecast wait for the order; the lamps ordered and all the parts do not", () => {
  const ds = released("ATO"), { plan } = computePlanBundle(ds), lamps = plan.orders.filter((o) => o.kind === "make" && o.product === "LAMP");
  const qty = (list: typeof lamps) => Math.round(list.reduce((t, o) => t + o.qty, 0));
  // The 100 in stock go out by date: 8 a day for the forecast on the 4th to the 6th and 60 + 8 on the 7th, then 8 for the 8th: all 100 gone.
  // So the 350 for the 27th are all to be made, and the other 400 are for the forecast.
  assert.equal(qty(lamps.filter((o) => o.convertible)), 350);
  assert.equal(qty(lamps.filter((o) => !o.convertible)), 400);
  assert.ok(plan.orders.filter((o) => o.kind === "buy" || o.product === "BASE").every((o) => o.convertible));
  const firm = firmOrders(ds, { ids: plan.orders.filter((o) => o.kind !== "transfer").map((o) => o.id) }), made = firm.report.firmed.filter((f) => f.product === "LAMP");
  assert.equal(made.reduce((t, f) => t + f.qty, 0), 350);
  // the same under the default strategy: nothing waits
  assert.ok(runPlan(released("MTS_CONSUME")).orders.filter((o) => o.kind === "make").every((o) => o.convertible));
});

test("CHAIN-ATO-LOT a run made in lots of 100 can start as soon as a customer's order needs part of it", () => {
  // nothing in stock, lots of 100; a forecast of 100 for the week of 11 Jan, and 60 of it ordered for the 13th: 40 forecast + 60 ordered = 100, one lot.
  // The next week's 100 are forecast alone, so that lot waits.
  const ds: any = { settings: { currency: "INR", planning_start: START, horizon_days: 28, bucket: "week" }, locations: [{ id: "P", type: "plant" }], products: [{ id: "LAMP", type: "FG" }], resources: [], purchasing_sources: [], lanes: [], receipts: [], history: [],
    location_products: [{ location: "P", product: "LAMP", on_hand: 0, strategy: "ATO", lot_sizing: { policy: "FIXED", fixed_qty: 100 } }],
    production_sources: [{ id: "MAKE", location: "P", product: "LAMP", components: [], operations: [], fixed_lead_time_workdays: 1 }],
    demand: [...["2027-01-11", "2027-01-18"].map((date, i) => ({ id: "F" + i, kind: "forecast", location: "P", product: "LAMP", date, qty: 100, period_days: 7 })), { id: "SO", kind: "sales_order", location: "P", product: "LAMP", date: "2027-01-13", qty: 60 }] };
  const runs = runPlan(ds).orders.sort((a, b) => a.due_date.localeCompare(b.due_date));
  assert.deepEqual(runs.map((o) => [o.qty, o.convertible]), [[100, true], [100, false]]);
  assert.deepEqual(firmOrders(ds, { ids: runs.map((o) => o.id) }).report.firmed.map((f) => f.qty), [100]);
});

test("CHAIN-ASSEMBLY-USED bases a run has used come out of their forecast, before and after it is posted", () => {
  const ds = released("ASSEMBLY");
  // no orders, 500 bases and shades in stock, and a run of 80 lamps on Wed 6 Jan: 800 forecast - 80 it uses up + 80 - 500 = 300
  Object.assign(ds, { demand: ds.demand.filter((d: any) => d.kind === "forecast"), location_products: ds.location_products.map((l: any) => ({ ...l, on_hand: MADE[1] === l.product || l.product === "SHADE" ? 500 : 0 })),
    receipts: [{ id: "WO-1", kind: "production", location: "P", product: "LAMP", qty: 80, ordered_qty: 80, start_date: "2027-01-06", due_date: "2027-01-06", source: "MAKE-LAMP" }] });
  assert.equal(planned(ds, "BASE"), 300);
  // posted: 420 in stock, and 720 of the forecast to come
  const done = must(postActual(ds, { action: "receive", order: "WO-1", qty: 80, date: "2027-01-06" } as never));
  assert.equal(stock(done, "BASE"), 420);
  assert.equal(planned(done, "BASE"), 300);
  // half posted: the same
  assert.equal(planned(must(postActual(ds, { action: "receive", order: "WO-1", qty: 30, date: "2027-01-06" } as never)), "BASE"), 300);
  // the use of the bases taken back: 500 in stock again and none of the forecast used: 800 - 500 = 300
  const issue = done.movements.find((m: any) => m.type === "issue" && m.product === "BASE"), back = must(postActual(done, { action: "reverse", movement: issue.id, date: "2027-01-06" } as never));
  assert.equal(stock(back, "BASE"), 500);
  assert.equal(planned(back, "BASE"), 300);
});

test("CHAIN-ASSEMBLY-CLOSED what a closed week had left of the forecast still counts for an order just after it", () => {
  // no lamps or bases in stock, plenty of parts; 150 lamps for Fri 22 Jan, week 3, and nothing used in weeks 1 and 2.
  // They leave on the 21st; 15 h on the line, so made on the 19th and 20th, and the bases are needed on the 19th.
  // On 4 Jan: 800 of forecast, 150 of them this order's. On 11 Jan: 700. On 18 Jan 600 are still to come: the order takes week 3 (100)
  // and 50 of week 2, a week before it, so 500 + 150 = 650. The same as when the orders use up the forecast of the lamps themselves.
  for (const [s, product] of [["ASSEMBLY", "BASE"], ["MTS_CONSUME", "LAMP"]] as const) {
    let ds = released(s);
    ds.demand = [...ds.demand.filter((d: any) => d.kind === "forecast"), { id: "SO-2", kind: "sales_order", location: "K", product: "LAMP", date: "2027-01-22", qty: 150, price: 200 }];
    for (const l of ds.location_products) l.on_hand = MADE.includes(l.product) ? 0 : 9999;
    const seen = [planned(ds, product)];
    for (const day of ["2027-01-11", "2027-01-18"]) { ds = rollForward(ds, day).dataset; seen.push(planned(ds, product)); }
    assert.deepEqual(seen, [800, 700, 650], s);
  }
});

test("CHAIN-MTO-RELEASE no forecast is released for a customer whose supplier makes to order, and it is named", () => {
  const { dataset, release } = releaseForecast(lampWorks("MTO"));
  assert.equal(release.records, 0);
  assert.deepEqual(release.made_to_order, [{ location: "K", product: "LAMP" }]);
  assert.equal(dataset.demand!.filter((d) => d.kind === "forecast").length, 0);
  assert.ok(!runPlan(dataset).issues.some((i) => i.code === "MTO_WITH_FORECAST"));
  assert.equal(releaseForecast(lampWorks("ATO")).release.records, 8);
});

test("CHAIN-LAST-WEEK the last week closed counts in the next forecast, whatever day its last sale left", () => {
  // sold 100 a week; in the week of 4 Jan 140 leave on the Tuesday and nothing after. Naive: next week as last week, 140.
  const ds = lampWorks("MTS");
  Object.assign(ds, { forecasting: { models: ["naive"], outlier_method: "none" }, demand: [{ id: "SO-9", kind: "sales_order", location: "K", product: "LAMP", date: "2027-01-06", qty: 140, price: 200 }] });
  ds.location_products[0].on_hand = 200;
  const sent = must(salesAction(ds, { action: "issue", order: "SO-9", qty: 140, date: "2027-01-05" } as never)), next = rollForward(sent, "2027-01-11").dataset as any;
  const fc = runForecast(next).series.find((x) => x.key === "K|LAMP")!;
  assert.equal(fc.history.at(-1)!.raw, 140);
  assert.deepEqual(fc.forecast.map((p) => p.released_qty), Array(8).fill(140));
  // rolled three weeks at once: the sale's own week is known, the two after it are not
  const far = runForecast(rollForward(sent, "2027-01-25").dataset as any).series.find((x) => x.key === "K|LAMP")!;
  assert.deepEqual([far.history.at(-1)!.start, far.history.at(-1)!.raw], ["2027-01-04", 140]);
  // while the week is still open its sales are not taken for the whole of it
  assert.equal(runForecast(sent).series.find((x) => x.key === "K|LAMP")!.history.at(-1)!.raw, 100);
});
