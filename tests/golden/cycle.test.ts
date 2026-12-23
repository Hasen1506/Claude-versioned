// The monthly S&OP cycle's figures: what the owner of each step signs. Worked by hand from the demand, the price list
// and the capacity plan's own rules; nothing here was copied from the engine.
import { computeCycleFigures } from "../../server/engine/cycle.ts";
import { T, base, buy, dem, lp, res, route } from "./fixtures.ts";

const months = (ds: any, step: string, ...keys: string[]) => computeCycleFigures(ds, step).months.map((m: any) => keys.map((k) => m[k]));

// Plan from Mon 4 Jan 2027 for 56 days = 28 days of January and 28 of February. 150 on the shelf, bought at 10, sold at 100.
// Due: 20 that should have left on 1 Jan (still owed, so January's), 100 on 18 Jan, 100 on 15 Feb.
const shop = () => base({
  settings: { horizon_days: 56 }, purchasing_sources: [buy()], location_products: [lp({ on_hand: 150 })],
  demand: [dem(20, "2027-01-01", { id: "OLD" }), dem(100, "2027-01-18", { id: "A" }), dem(100, "2027-02-15", { id: "B" })],
});

// January 20 + 100 = 120 units × 100 = 12,000; February 100 × 100 = 10,000.
T("CYC-01 an overdue order is still demand: it counts in the first month", [[120, 12000], [100, 10000]], () => months(shop(), "demand", "demand_qty", "demand_revenue"));

// January ships 120 from the 150: 30 left, worth 30 × 10 = 300. February needs 100, has 30, buys 70: nothing left.
T("CYC-02 stock at the month's end is what the plan leaves, not a share of an average", [[120, 300], [100, 0]], () => months(shop(), "supply", "supply_qty", "stock_value"));

// January buys nothing and keeps 30 for 28 days: 300 × 18% × 28 ÷ 365 = 4.14. February buys 70 × 10 = 700.
// Margin: 12,000 − 4.14 = 11,995.86 and 10,000 − 700 = 9,300.
T("CYC-03 each month carries its own cost and margin", [[4.14, 11995.86], [700, 9300]], () => months(shop(), "supply", "supply_cost", "supply_margin"));

// One line, 8 hours a day, 1 hour a unit. 4–31 January has 20 working days = 160 hours, 1–28 February the same.
// 200 asked for on 29 January and 100 on 26 February: January makes 160, February the 40 left over and its own 100.
const line = () => base({ settings: { horizon_days: 56 }, location_products: [lp()], resources: [res()], production_sources: [route()], demand: [dem(200, "2027-01-29"), dem(100, "2027-02-26")] });
T("CYC-04 what a full month can't make is supplied in the next one", [[200, 160], [100, 140]], () => months(line(), "supply", "demand_qty", "supply_qty"));
T("CYC-05 the note says how much leaves in the month it was asked for: (160 + 100) of 300 = 86.7%", true, () => computeCycleFigures(line(), "supply").notes.some((n: string) => n.includes("86.7%")));

// The order for 100 on 18 January was agreed at 90, not the list's 100: 20 × 100 + 100 × 90 = 11,000.
T("CYC-06 an order's own price counts, in the demand and in the supply", [[11000, 11000], [10000, 10000]], () => {
  const ds = shop(); ds.demand[1].price = 90;
  return months(ds, "supply", "demand_revenue", "supply_revenue");
});

// Two products, 30 units each, both due on Fri 8 January and both made on one line at 1 hour a unit: each needs four of
// the days Tue to Fri, so 60 hours fall in a week of 40 hours = 150%. The month has 160. The month has room, that week has not.
T("CYC-07 a full week inside a month with room is said, and is not called a limit of the month", [0, true], () => {
  const f = computeCycleFigures(base({
    settings: { horizon_days: 56 }, products: [{ id: "FG", type: "FG", price: 100 }, { id: "FG2", type: "FG", price: 100 }],
    location_products: [lp(), lp({ product: "FG2" })], resources: [res({ name: "Line one" })],
    production_sources: [route(), route({ id: "MK2", product: "FG2" })], demand: [dem(30, "2027-01-08"), dem(30, "2027-01-08", { product: "FG2" })],
  }), "supply");
  return [f.limits.length, f.notes.some((n: string) => n.includes("Line one") && n.includes("150%"))];
});
