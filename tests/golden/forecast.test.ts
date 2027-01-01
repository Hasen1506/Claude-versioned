// Hand-worked forecast cases. 2027-01-04 is a Monday; forecast weeks count from the planning start.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { releaseForecast, runForecast, runValueAdd } from "../../server/engine/forecast.ts";
import { buildHistory } from "../../server/engine/periods.ts";
import { runHierarchicalForecast } from "../../server/engine/demandIntel.ts";
import { getExample } from "../../server/examples.ts";

const base = (o: any = {}): any => ({
  locations: [{ id: "P", type: "plant" }, { id: "SUP", type: "supplier" }],
  products: [{ id: "FG", type: "FG", price: 100 }, { id: "NEW", type: "FG", price: 100 }],
  location_products: [], production_sources: [], lanes: [], resources: [], demand: [], receipts: [], history: [],
  purchasing_sources: ["FG", "NEW"].map((product) => ({ id: product, supplier: "SUP", location: "P", product, lead_time_days: 7, price: 10 })),
  ...o,
  settings: { company_name: "T", currency: "INR", planning_start: "2027-01-04", horizon_days: 56, ...(o.settings || {}) },
});
const iso = (from: string, days: number) => new Date(Date.parse(from) + days * 86_400_000).toISOString().slice(0, 10);
const row = (date: string, qty: number, o: any = {}) => ({ location: "P", product: "FG", date, qty, ...o });
/** n weekly rows, the last dated 2026-12-28 (the week before the plan starts). */
const weekly = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => row(iso("2026-12-28", -7 * (n - 1 - i)), f(i)));
const months = (years: number[], f: (m: number) => number) =>
  years.flatMap((y) => Array.from({ length: 12 }, (_, m) => row(`${y}-${String(m + 1).padStart(2, "0")}-01`, f(m))));
const fg = (history: any[], o: any = {}) => runForecast(base({ history, ...o })).series.find((s) => s.product === "FG")!;
const finals = (s: any, n = 8) => s.forecast.slice(0, n).map((p: any) => p.final);
const total = (a: number[]) => a.reduce((s, x) => s + x, 0);

test("level: 100 every week forecasts 100", () => {
  assert.deepEqual(finals(fg(weekly(30, () => 100))), Array(8).fill(100));
});

test("trend: 100 + 5 a week keeps rising from where it is", () => {
  // the next weeks of the line are 250, 255, 260, 265: a flat or falling forecast would be far off
  const f = finals(fg(weekly(30, (i) => 100 + 5 * i)), 4);
  assert.ok(f[0] >= 245 && f[0] <= 255 && f[3] > f[0] && f[3] <= 270, String(f));
});

test("season with gaps: weeks without a row are the empty part of the season", () => {
  // 8-week cycle starting with an empty week, 48 weeks: week 49 is phase 0 again
  const cycle = [0, 30, 40, 50, 60, 50, 40, 30];
  const s = fg(weekly(48, (i) => cycle[i % 8]).filter((r) => r.qty), { forecasting: { season_length: 8 } });
  assert.deepEqual(finals(s), cycle);
});

test("intermittent: 100 every fourth week is 25 a week, and says zeros were counted", () => {
  const s = fg(weekly(24, (i) => (i % 4 === 3 ? 100 : 0)).filter((r) => r.qty));
  assert.equal(s.segment.pattern, "intermittent");
  for (const q of finals(s)) assert.ok(q >= 20 && q <= 30, String(finals(s)));
  // rows at weeks 3, 7 .. 23: from week 3 to week 23 is 21 weeks, 6 of them sold
  assert.match(s.basis, /15 weeks with no rows counted as zero sales/);
});

test("monthly: 433 a month is about 100 a week and the units are conserved", () => {
  const s = fg(months([2026], () => 433), { settings: { horizon_days: 182 } });
  // 182 days from 01-04: Jan 28/31 x 433 = 391, Feb..Jun 5 x 433 = 2165, 1-4 Jul 4/31 x 433 = 56; total 2612
  assert.ok(Math.abs(total(finals(s, 26)) - 2612) <= 2, String(total(finals(s, 26))));
  // 433/31 x 7 = 97.8, 433/28 x 7 = 108.25
  for (const q of finals(s, 26)) assert.ok(q >= 97 && q <= 109, String(finals(s, 26)));
  assert.match(s.basis, /Monthly sales, spread over each month's days/);
  // the history shown is weekly too, and the part weeks at its ends are not shown as a fall
  assert.ok(s.history.every((h) => h.raw >= 97 && h.raw <= 109), JSON.stringify(s.history.map((h) => h.raw)));
});

test("monthly forecast of monthly sales: twelve real months of 433", () => {
  const s = fg(months([2025, 2026], () => 433), { forecasting: { period: "month" }, settings: { planning_start: "2027-01-01", horizon_days: 365 } });
  assert.deepEqual(s.forecast.map((p) => p.start.slice(5)), ["01-01", "02-01", "03-01", "04-01", "05-01", "06-01", "07-01", "08-01", "09-01", "10-01", "11-01", "12-01"]);
  assert.deepEqual(finals(s, 12), Array(12).fill(433));
});

test("leap year: 10 a day forecast by month gives February its 29 days", () => {
  const history = Array.from({ length: 730 }, (_, i) => row(iso("2026-01-01", i), 10));
  const s = fg(history, { forecasting: { period: "month" }, settings: { planning_start: "2028-01-01", horizon_days: 366 } });
  assert.deepEqual(finals(s, 4), [310, 290, 310, 300]);
  assert.equal(total(finals(s, 12)), 3660);
});

test("a plan that starts mid-month releases only the days inside it", () => {
  // 17 Jan to 31 Jan = 15 of 31 days of 310 = 150; February whole = 310
  const s = fg(months([2026], () => 310), { forecasting: { period: "month" }, settings: { planning_start: "2027-01-17", horizon_days: 43 } });
  assert.deepEqual(s.forecast.map((p) => p.released_qty), [150, 310]);
});

test("daily: a shop closed at weekends sells 50 a week", () => {
  const history = Array.from({ length: 56 }, (_, i) => row(iso("2026-11-09", i), 10)).filter((_, i) => i % 7 < 5);
  const s = fg(history);
  assert.deepEqual(finals(s), Array(8).fill(50));
  assert.match(s.basis, /Daily sales, added up into weeks/);
});

test("stock-out: the empty week and the turned-away units are demand", () => {
  const history = weekly(20, () => 100);
  history[10] = { ...history[10], qty: 0, stockout: true } as any;
  history[15] = { ...history[15], qty: 40, lost_qty: 60 } as any;
  assert.deepEqual(finals(fg(history)), Array(8).fill(100));
});

test("new product: half of the like product from launch, built up over two weeks", () => {
  const res = runForecast(base({
    history: weekly(20, () => 100),
    npi: [{ location: "P", product: "NEW", like_product: "FG", scale: 0.5, launch_date: "2027-01-18", ramp_periods: 2 }],
  }));
  const s = res.series.find((x) => x.product === "NEW")!;
  assert.deepEqual(finals(s, 4), [0, 0, 25, 50]);
  assert.equal(s.segment.lifecycle, "npi");
});

test("release writes exactly the forecast, and typed demand it does not replace stays", () => {
  const typed = (product: string, date: string, qty: number) => ({ kind: "forecast", location: "P", product, date, qty });
  const ds = base({
    history: months([2026], () => 433),
    // one typed record inside the window of a forecast product, one after it, one of a product without history
    demand: [typed("FG", "2027-01-11", 70), typed("FG", "2027-06-07", 80), typed("NEW", "2027-01-11", 500)],
  });
  const sum = total(finals(runForecast(ds).series[0]));
  const { dataset, release } = releaseForecast(ds);
  const written = dataset.demand!.filter((d) => d.released);
  assert.equal(total(written.map((d) => d.qty)), sum);
  assert.equal(release.total_qty, sum);
  assert.deepEqual(dataset.demand!.filter((d) => !d.released).map((d) => d.qty), [80, 500]);
  assert.deepEqual(release.typed_replaced, [{ location: "P", product: "FG", records: 1, qty: 70 }]);
  assert.equal(release.replaced, 1);
  // releasing again changes nothing
  assert.equal(total(releaseForecast(dataset).dataset.demand!.map((d) => d.qty)), sum + 580);
});

test("release names the series whose earlier forecast it removes", () => {
  const ds = base({ history: weekly(10, () => 100), demand: [{ kind: "forecast", location: "P", product: "NEW", date: "2027-01-11", qty: 9, released: true }] });
  const { release } = releaseForecast(ds);
  assert.deepEqual(release.dropped, [{ location: "P", product: "NEW" }]);
});

test("ABC: the product with almost all the revenue is class A", () => {
  const res = runForecast(base({ history: [...weekly(10, () => 1000), ...weekly(10, () => 1).map((r) => ({ ...r, product: "NEW" }))] }));
  assert.equal(res.series.find((s) => s.product === "FG")!.segment.abc, "A");
});

test("value add: a first period has no naive forecast and is not scored as a perfect one", () => {
  // naive for week 2 is week 1's sales (100) against 150: 50/150; week 1 has nothing before it
  const va = runValueAdd(base({ accuracy: [
    { location: "P", product: "FG", start: "2026-12-14", end: "2026-12-20", forecast: 100, actual: 100 },
    { location: "P", product: "FG", start: "2026-12-21", end: "2026-12-27", forecast: 150, actual: 150 },
  ] }));
  assert.equal(va.total.layers[0].wape, 0.333);
  assert.equal(va.measured, 1);
});

test("demand intelligence shows no invented accuracy figures", () => {
  const ds = getExample("kitchenware_network")!;
  assert.ok(!("estimated_wape_reduction_pp" in runHierarchicalForecast(ds).summary));
});

test("hierarchy: series that only add up are reconciled without moving", () => {
  // two places each selling exactly 100 and 50 a week: every level's own forecast is the sum
  const h = runHierarchicalForecast(base({
    locations: [{ id: "P", type: "plant" }, { id: "Q", type: "dc" }, { id: "SUP", type: "supplier" }],
    purchasing_sources: ["P", "Q"].map((location) => ({ id: location, supplier: "SUP", location, product: "FG", lead_time_days: 7, price: 10 })),
    history: [...weekly(20, () => 100), ...weekly(20, () => 50).map((r) => ({ ...r, location: "Q" }))],
  }));
  assert.equal(h.summary.base_total, 1200);
  assert.equal(h.summary.mint_total, 1200);
});

/** The forecast made eight weeks before the history ends, against what then sold; baseline: the same week a year
 *  earlier, or the last week sold where there is less than a year. */
function holdout(ds: any) {
  const last = (ds.history as any[]).map((r) => r.date).sort().at(-1)!;
  const start = iso(last, -49);
  const res = runForecast({ ...ds, overrides: [], family_overrides: [], demand: [], settings: { ...ds.settings, planning_start: start, horizon_days: 56 } });
  let actual = 0;
  let champion = 0;
  let naive = 0;
  for (const s of res.series.filter((x) => x.champion)) {
    const sold = new Map<string, number>();
    for (const r of ds.history) if (`${r.location}|${r.product}` === s.key) sold.set(r.date, (sold.get(r.date) ?? 0) + r.qty);
    const fallback = sold.get(iso(start, -7)) ?? 0;
    s.forecast.forEach((p, i) => {
      const a = sold.get(iso(start, 7 * i)) ?? 0;
      actual += a;
      champion += Math.abs(p.final - a);
      naive += Math.abs((sold.get(iso(start, 7 * i - 364)) ?? fallback) - a);
    });
  }
  return { champion: champion / actual, naive: naive / actual };
}

const example = (name: string) => JSON.parse(readFileSync(new URL(`../../scp/examples/${name}.json`, import.meta.url), "utf8"));
test("backtest of the shipped examples: on average the forecast beats seasonal naive", (t) => {
  const all = [
    ...["kitchenware_network", "chennai_port_pumps"].map((n) => [n, example(n)]),
    ...["pharma_cold_chain", "auto_tier1_ev", "apparel_omnichannel", "cpg_fresh_dairy", "semicon_electronics", "d2c_quick_commerce",
      "wholesale_distributor", "aerospace_mro_spares", "specialty_chemicals"].map((n) => [n, getExample(n)]),
  ] as [string, any][];
  let champion = 0;
  let naive = 0;
  for (const [name, ds] of all) {
    assert.ok(ds?.history?.length, name);
    const r = holdout(ds);
    t.diagnostic(`${name}: forecast misses by ${(r.champion * 100).toFixed(1)}%, seasonal naive by ${(r.naive * 100).toFixed(1)}%`);
    champion += r.champion / all.length;
    naive += r.naive / all.length;
  }
  t.diagnostic(`average: ${(champion * 100).toFixed(1)}% against ${(naive * 100).toFixed(1)}%`);
  assert.ok(champion <= naive, `champion ${champion} naive ${naive}`);
});

test("sales told by the day after monthly totals: the totals are still months, and the days add up to theirs", () => {
  // January to November 2026 at 100 a month on the 1st. December by the day: 10 on the 1st and 3 on each of the 30 days after, 100.
  const days = Array.from({ length: 31 }, (_, i) => row(iso("2026-12-01", i), i ? 3 : 10, { period_days: 1 }));
  const [s] = buildHistory(base({ history: [...months([2026], () => 100).slice(0, 11), ...days] }), "week", Date.parse("2027-01-04") / 86_400_000);
  assert.deepEqual([s.cadence, s.raw], ["monthly", Array(12).fill(100)]);
});
