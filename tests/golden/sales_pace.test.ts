// What is really selling: sold against forecast, the speed, whether it changes, and how long the stock lasts at it.
// Every expected value is worked out by hand in the comment above it. The plan starts on Mon 4 Jan 2027, so the last four
// weeks are 7 Dec to 3 Jan and the four before them 9 Nov to 6 Dec.
import { runActuals } from "../../server/engine/journal.ts";
import { addDays } from "../../server/engine/core.ts";
import { T, base, lp } from "./fixtures.ts";

const day = (date: string, qty: number, o: any = {}) => ({ location: "P", product: "FG", date, qty, promo: false, lost_qty: 0, stockout: false, from_journal: true, ...o });
const total = (date: string, qty: number, o: any = {}) => day(date, qty, { from_journal: false, ...o });
/** Eight weekly totals, dated on their Mondays from 9 Nov on. */
const weeks = (...q: (number | null)[]) => q.flatMap((v, i) => (v === null ? [] : [total(addDays("2026-11-09", 7 * i), v)]));
const sales = (o: any) => runActuals(base({ location_products: [lp({ on_hand: 100 })], ...o })).sales;
const row = (o: any) => sales(o).rows[0]!;
const pick = (r: any, ...keys: string[]) => Object.fromEntries(keys.map((k) => [k, r[k]]));

// 70 a week, then 105 a week. 4 x 105 = 420 over 28 days is 15 a day; 280 over 28 was 10 a day: half as much again, in all four weeks.
// 100 in stock: 15 a day from 4 Jan takes 90 in six days, 4 to 9 Jan, and the last 10 go on the 10th. 50 more come on the 12th: two days too late.
T("PACE-01 speed, change and the day the stock is gone", { week_sold: 105, pace: 15, pace_before: 10, change: 0.5, trend: "up", stock: 100, days_left: 6, runs_out_on: "2027-01-10", next_in: { date: "2027-01-12", qty: 50, late: false }, gap: true }, () =>
  pick(row({ history: weeks(70, 70, 70, 70, 105, 105, 105, 105), receipts: [{ id: "PO", kind: "purchase", location: "P", product: "FG", qty: 50, due_date: "2027-01-12", source: "PU" }] }),
    "week_sold", "pace", "pace_before", "change", "trend", "stock", "days_left", "runs_out_on", "next_in", "gap"));
// The same delivery on the 10th itself is there in time.
T("PACE-01-INTIME a delivery on the day the last is sold closes the gap", false, () =>
  row({ history: weeks(70, 70, 70, 70, 105, 105, 105, 105), receipts: [{ id: "PO", kind: "purchase", location: "P", product: "FG", qty: 50, due_date: "2027-01-10", source: "PU" }] }).gap);

// 70 in each of three weeks and 210 in the last: 420 again, 15 a day against 10, but one week in four sold more, not three. One big order.
T("PACE-02 one big order is not speeding up", { pace: 15, change: 0.5, trend: "steady" }, () => pick(row({ history: weeks(70, 70, 70, 70, 70, 70, 70, 210) }), "pace", "change", "trend"));
// 42 against 70: 6 a day against 10, two fifths less, in every week.
T("PACE-03 slowing down", { pace: 6, change: -0.4, trend: "down" }, () => pick(row({ history: weeks(70, 70, 70, 70, 42, 42, 42, 42) }), "pace", "change", "trend"));
// 77 against 70 is a tenth more: less than a fifth.
T("PACE-04 a tenth more is steady", { change: 0.1, trend: "steady" }, () => pick(row({ history: weeks(70, 70, 70, 70, 77, 77, 77, 77) }), "change", "trend"));

// The week under way, Mon 4 to Sun 10 Jan, with 20, 16 and 18 delivered on Mon, Tue and Wed: 54. The forecast is 70 for the week, spread over its
// five working days, 14 a day: 42 by Wednesday. Stock is as of Thu 7 Jan.
T("PACE-05 the week under way is held against the forecast for its days so far", { up_to: "2027-01-06", week_start: "2027-01-04", week_end: "2027-01-10", week_over: false, week_sold: 54, week_forecast: 42, stock_on: "2027-01-07" }, () =>
  pick(sales({ history: [day("2027-01-04", 20), day("2027-01-05", 16), day("2027-01-06", 18)], demand: [{ kind: "forecast", location: "P", product: "FG", date: "2027-01-04", period_days: 7, qty: 70 }] }),
    "up_to", "week_start", "week_end", "week_over", "week_sold", "week_forecast", "stock_on"));
// Only three days of sales are known: 54 over 3 days is 18 a day, not 54 over four weeks. There is nothing to compare it with.
T("PACE-05-FEW days before the first sale do not count", { pace: 18, pace_before: null, change: null, trend: "unknown", days_left: 5 }, () =>
  pick(row({ history: [day("2027-01-04", 20), day("2027-01-05", 16), day("2027-01-06", 18)] }), "pace", "pace_before", "change", "trend", "days_left"));

// Nobody entered a sale in the week of 21 Dec: 3 x 84 = 252 over the 21 days that are known is 12 a day, not 9 over 28. That week is not a zero on the chart.
T("PACE-06 a week nobody entered is not a week without sales", { weeks_now: 3, pace: 12, sold: [70, 70, 70, 70, 84, 84, null, 84] }, () => {
  const s = sales({ history: weeks(70, 70, 70, 70, 84, 84, null, 84) });
  return { weeks_now: s.weeks_now, pace: s.rows[0]!.pace, sold: s.rows[0]!.weeks.map((w: any) => w.sold) };
});

// 30 delivered and 9 of them brought back in the week of 28 Dec: 21 sold, 3 a day over its 7 days from the first sale.
T("PACE-07 what was brought back is not sold", { week_sold: 21, pace: 3 }, () => pick(row({ history: [day("2026-12-28", 30), day("2027-01-03", -9)] }), "week_sold", "pace"));

// X is sold for the first time on 21 Dec, 63 a week, while FG has sold for eight weeks: 126 over the two weeks since, 9 a day, and new.
T("PACE-08 a new product is measured from its first week", { pace: 9, trend: "new", change: null }, () =>
  pick(sales({ products: [{ id: "FG", type: "FG" }, { id: "X", type: "FG" }], history: [...weeks(70, 70, 70, 70, 70, 70, 70, 70), total("2026-12-21", 63, { product: "X" }), total("2026-12-28", 63, { product: "X" })] }).rows.find((r: any) => r.product === "X"), "pace", "trend", "change"));

// Two customers are supplied by the depot: 35 and 42 a week are 77 a week of its stock, 11 a day. 55 there lasts 5 days exactly: none is left on 9 Jan.
T("PACE-09 what customers buy comes out of the stock that serves them", { location: "DC", customers: 2, week_sold: 77, pace: 11, stock: 55, days_left: 5, runs_out_on: "2027-01-09" }, () => {
  const b = base();
  return pick(row({ locations: [...b.locations, { id: "C2", type: "customer" }], location_products: [lp({ location: "DC", on_hand: 55 })], lanes: ["C", "C2"].map((c) => ({ id: "L" + c, origin: "DC", destination: c, modes: [{ mode: "road", transit_days: 1 }] })),
    history: [35, 42].flatMap((q, i) => weeks(q, q, q, q, q, q, q, q).map((h) => ({ ...h, location: i ? "C2" : "C" }))) }), "location", "customers", "week_sold", "pace", "stock", "days_left", "runs_out_on");
});

// A month's total on the 1st: 300 for November and 310 for December. Both are 10 a day. The last day known is
// 31 Dec, so the last four weeks are 4 to 31 Dec: 280. The four before, 6 Nov to 3 Dec, are 280 as well. The week of 28 Dec has four days of December: 40.
T("PACE-10 a month's total is spread over its days", { up_to: "2026-12-31", spread: "month", week_sold: 40, pace: 10, trend: "steady" }, () => {
  const s = sales({ history: [total("2026-11-01", 300), total("2026-12-01", 310)] });
  return { up_to: s.up_to, spread: s.spread, ...pick(s.rows[0], "week_sold", "pace", "trend") };
});

// A week that is closed keeps its forecast in the log: 91 forecast, 70 sold.
T("PACE-11 a closed week is held against the forecast it had", { week_over: true, week_sold: 70, week_forecast: 91 }, () =>
  pick(sales({ history: weeks(70, 70, 70, 70, 70, 70, 70, 70), accuracy: [{ location: "P", product: "FG", start: "2026-12-28", end: "2027-01-04", forecast: 91, actual: 70 }] }), "week_over", "week_sold", "week_forecast"));

// Made to order: there is no stock to last, so no day is given. And with no sale entered at all there is nothing to show.
T("PACE-12 made to order has no stock to run out of", { made_to_order: true, days_left: null, runs_out_on: null, gap: false }, () =>
  pick(row({ history: weeks(70, 70, 70, 70, 70, 70, 70, 70), location_products: [lp({ on_hand: 0, strategy: "MTO" })] }), "made_to_order", "days_left", "runs_out_on", "gap"));
T("PACE-13 no sales entered, no figures", { up_to: null, rows: [] }, () => pick(sales({}), "up_to", "rows"));

// Seven weeks of 70 as weekly totals, and the eighth, 28 Dec to 3 Jan, told day by day: 10 on each of its seven days, 70.
// The totals are still weeks, so each four weeks hold 280 over 28 days: 10 a day, and steady.
T("PACE-DAYS sales told by the day after weekly totals leave the totals weeks", { spread: "week", up_to: "2027-01-03", pace: 10, pace_before: 10, trend: "steady" }, () => {
  const s = sales({ history: [...weeks(70, 70, 70, 70, 70, 70, 70), ...[0, 1, 2, 3, 4, 5, 6].map((i) => total(addDays("2026-12-28", i), 10, { period_days: 1 }))] });
  return { spread: s.spread, up_to: s.up_to, ...pick(s.rows[0], "pace", "pace_before", "trend") };
});
