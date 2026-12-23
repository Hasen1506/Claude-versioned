// The coming weeks of the forecast against the orders already taken. Sales were 100 every week, so the forecast is
// 100 a week. The plan starts Monday 2027-01-04; week 1 is 4-10 January, week 2 is 11-17 January.
import assert from "node:assert/strict";
import test from "node:test";
import { runForecast } from "../../server/engine/forecast.ts";
import { runOrdersAhead } from "../../server/engine/ordersAhead.ts";
import { base } from "./fixtures.ts";

const iso = (days: number) => new Date(Date.parse("2027-01-04") + days * 86_400_000).toISOString().slice(0, 10);
const history = Array.from({ length: 30 }, (_, i) => ({ location: "P", product: "FG", date: iso(-7 * (30 - i)), qty: 100 }));
const order = (id: string, date: string, qty: number, o: any = {}) => ({ id, kind: "sales_order", location: "P", product: "FG", date, qty, priority: 1, customer: "C", ...o });
const make = (demand: any[] = [], o: any = {}): any => ({ ...base({ demand }), history, ...o });
const weeks = (ds: any, on_order: (number | null)[] = []) => runOrdersAhead(ds, { periods: 4, on_order }).rows.find((r) => r.product === "FG")!.periods.map((p) => p.expected);

test("ORD-01: no orders and no share entered: the forecast stands", () => {
  // Nothing is known beyond the forecast, so 100 a week and nothing to change.
  const r = runOrdersAhead(make());
  assert.deepEqual(r.rows[0].periods.map((p) => p.expected), [100, 100, 100, 100]);
  assert.deepEqual(r.changes, []);
});

test("ORD-02: more ordered than forecast raises that week only", () => {
  // Week 2 has 70 + 60 = 130 ordered against 100 forecast: at least 130. Week 1 has 80, under 100: it stays 100.
  const r = runOrdersAhead(make([order("A", "2027-01-05", 80), order("B", "2027-01-11", 70), order("D", "2027-01-17", 60)]));
  assert.deepEqual(r.rows[0].periods.map((p) => p.expected), [100, 130, 100, 100]);
  assert.deepEqual(r.changes.map((c) => [c.date, c.qty]), [["2027-01-11", 130]]);
  assert.equal(r.totals.raised, 1);
});

test("ORD-03: with the usual share on order, the rest is still to come", () => {
  // Week 1 usually has 70% on order by now. 90 are ordered: 90 + 30% of 100 = 120.
  // Week 2 usually has 40%: 25 are ordered: 25 + 60% of 100 = 85.
  assert.deepEqual(weeks(make([order("A", "2027-01-05", 90), order("B", "2027-01-12", 25)]), [0.7, 0.4]), [120, 85, 100, 100]);
});

test("ORD-04: what has already left counts as ordered", () => {
  // An order for 120 of which 80 were delivered has 40 open: the customer still bought 120 this week.
  // Another order for 50 is delivered and closed: 120 + 50 = 170.
  const closed_orders = [{ kind: "sales", id: "Z", location: "P", product: "FG", ordered_qty: 50, delivered_qty: 50, due_date: "2027-01-06" }];
  assert.deepEqual(weeks(make([order("A", "2027-01-05", 40, { ordered_qty: 120 })], { closed_orders })), [170, 100, 100, 100]);
});

test("ORD-05: using the numbers and checking again changes nothing more", () => {
  // 90 + 30% of 100 = 120. Counted from the changed 120 it would have grown to 90 + 36 = 126.
  const ds = make([order("A", "2027-01-05", 90)]);
  const first = runOrdersAhead(ds, { on_order: [0.7] });
  ds.overrides = first.changes.map((c) => ({ ...c, change: null, author: "" }));
  assert.equal(runForecast(ds).series[0].forecast[0].final, 120);
  assert.deepEqual(runOrdersAhead(ds, { on_order: [0.7] }).changes, first.changes);
});

test("ORD-06: a number the planner entered stays", () => {
  const ds = make([order("A", "2027-01-05", 300)], { overrides: [{ location: "P", product: "FG", date: "2027-01-04", qty: 150, change: null, reason: "Agreed with sales", author: "" }] });
  const r = runOrdersAhead(ds);
  assert.deepEqual([r.rows[0].periods[0].expected, r.rows[0].periods[0].kept, r.totals.kept, r.changes.length], [150, true, 1, 0]);
});

test("ORD-07: a month the plan starts inside counts for its days in the plan", () => {
  // Monthly sales of 310. The plan starts on 17 January: 15 of 31 days are left, 310 x 15/31 = 150 of the forecast.
  // 180 are ordered for those days: at least 180, which is 180 x 31/15 = 372 for the whole month.
  const months = Array.from({ length: 24 }, (_, i) => ({ location: "P", product: "FG", date: `${2025 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`, qty: 310 }));
  const ds = make([order("A", "2027-01-20", 180)], { history: months, forecasting: { period: "month" } });
  Object.assign(ds.settings, { planning_start: "2027-01-17", horizon_days: 90 });
  const r = runOrdersAhead(ds, { periods: 1 });
  assert.deepEqual([r.rows[0].forecast, r.rows[0].expected], [150, 180]);
  assert.deepEqual(r.changes.map((c) => c.qty), [372]);
});

test("ORD-08: a share outside 0-100% is refused", () => {
  assert.throws(() => runOrdersAhead(make(), { on_order: [1.2] }), /between 0% and 100%/);
});
