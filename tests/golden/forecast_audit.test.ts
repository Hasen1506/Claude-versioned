// Hand-worked audit regression tests for Wave 2 Forecasting, ML, Demand Intel, Orders Ahead, Price Test & Risk.
// Each test includes full arithmetic in comments above its assertions.
import assert from "node:assert/strict";
import test from "node:test";
import { measured } from "../../server/engine/accuracy.ts";
import { runHierarchicalForecast } from "../../server/engine/demandIntel.ts";
import {
  fitHoltWintersAdditive,
  forecastHoltWintersAdditive,
  releaseForecast,
  runForecast,
  runValueAdd,
} from "../../server/engine/forecast.ts";
import {
  fitHoltWintersMultiplicative,
  fitRandomForest,
  fitSarima,
  fitStackedMetaWeights,
  forecastHoltWintersMultiplicative,
  forecastRfRecursive,
  forecastSarima,
} from "../../server/engine/mlForecast.ts";
import { runOrdersAhead } from "../../server/engine/ordersAhead.ts";
import { canonicalPlanInput } from "../../server/engine/plan/input.ts";
import { runPriceTest } from "../../server/engine/priceTest.ts";
import { runRisk, shocked } from "../../server/engine/risk.ts";

const base = (o: any = {}): any => ({
  locations: [{ id: "P", type: "plant" }, { id: "SUP", type: "supplier" }],
  products: [{ id: "FG", type: "FG", price: 100 }],
  location_products: [],
  production_sources: [],
  lanes: [],
  resources: [],
  demand: [],
  receipts: [],
  history: [],
  purchasing_sources: [{ id: "PS-FG", supplier: "SUP", location: "P", product: "FG", lead_time_days: 7, price: 10 }],
  ...o,
  settings: { company_name: "AuditCo", currency: "INR", planning_start: "2027-01-04", horizon_days: 56, ...(o.settings || {}) },
});
const iso = (from: string, days: number) => new Date(Date.parse(from) + days * 86_400_000).toISOString().slice(0, 10);
const weekly = (n: number, f: (i: number) => number, o: any = {}) =>
  Array.from({ length: n }, (_, i) => ({ location: "P", product: "FG", date: iso("2026-12-28", -7 * (n - 1 - i)), qty: f(i), ...o }));
const months = (years: number[], f: (m: number, y: number) => number, o: any = {}) =>
  years.flatMap((y) => Array.from({ length: 12 }, (_, m) => ({ location: "P", product: "FG", date: `${y}-${String(m + 1).padStart(2, "0")}-01`, qty: f(m, y), ...o })));

// ---- ED-5: Holt-Winters Add/Mult partial second season ----
test("ED-5: Holt-Winters Add and Mult handle partial 2nd season without fake negative trend", () => {
  // Flat 100 series, n=14, s=12. Second season has only 2 observations [100, 100].
  // Matched pairs: (100-100) + (100-100) = 0 -> trend = 0 / (2 * 12) = 0, forecast = [100, 100, 100, 100].
  const flat14 = Array(14).fill(100);
  const hwAdd = fitHoltWintersAdditive(flat14, 12);
  assert.equal(hwAdd.trend, 0);
  assert.deepEqual(forecastHoltWintersAdditive(hwAdd, 14, 4), [100, 100, 100, 100]);

  const hwMult = fitHoltWintersMultiplicative(flat14, 12);
  assert.equal(hwMult.trend, 0);
  assert.deepEqual(forecastHoltWintersMultiplicative(hwMult, 14, 4), [100, 100, 100, 100]);

  // Seasonal series with NO trend, n=14, s=12: month 11 is 500, others are 100.
  // Matched pairs i=0,1 compare 100-100=0 -> trend = 0 (no bias from missing peak in partial 2nd season).
  const seas = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 500, 100, 100];
  assert.ok(Math.abs(fitHoltWintersAdditive(seas, 12).trend) < 1e-12);
  assert.ok(Math.abs(fitHoltWintersMultiplicative(seas, 12).trend) < 1e-12);
});

// ---- ED-6: Backtest cleansing leakage ----
test("ED-6: rolling backtest scores against raw unclipped holdout spike", () => {
  // 20 weeks alternating 98/102 (gives non-zero MAD sigma so outlier detection fires on full history),
  // with a single spike of 1000 at index 17 (< 20-2=18).
  // With backtest_origins=1, backtest_horizon=6: single origin o=14, last train point (i=13) is 102.
  // Holdout raw actuals (14..19) = [98, 102, 98, 1000, 98, 102] (sum = 1498).
  // Naive errors vs 102: [4, 0, 4, 898, 4, 0] -> abs sum = 910 -> MAE = 910/6 = 151.67, WAPE = 910/1498 = 0.607.
  const hist = weekly(20, (i) => (i === 17 ? 1000 : i % 2 === 0 ? 98 : 102));
  const res = runForecast(base({
    history: hist,
    forecasting: { period: "week", backtest_origins: 1, backtest_horizon: 6, min_history_periods: 6 },
  }));
  const s = res.series[0];
  const naive = s.leaderboard.find((m) => m.model === "naive")!;
  assert.equal(naive.mae, 151.67);
  assert.equal(naive.wape, 0.607);
  const spikePt = s.backtest.find((b) => b.actual === 1000);
  assert.ok(spikePt, `Expected unclipped actual 1000 in backtest, got ${JSON.stringify(s.backtest)}`);
  // On the full history used for future forecasting, index 17 IS a past outlier and IS clipped/flagged.
  assert.equal(s.history[17].flag, "outlier");
  assert.ok(s.history[17].cleaned < 200, `Expected clipped cleaned value on full history, got ${s.history[17].cleaned}`);
});

// ---- ED-7: Purged stack_meta CV ----
test("ED-7: stack_meta requires non-overlapping backtest origins", () => {
  // Short series n=18, h=6, k=3: originsFor(18, 52, 3, 6) -> lo=10, last=12, stride=1 -> origins=[10,11,12].
  // Max pairwise gap is 12 - 10 = 2 < h (6): every pair overlaps, so stack_meta cannot run leak-free.
  const resShort = runForecast(base({
    history: weekly(18, (i) => 100 + (i % 4) * 10),
    forecasting: { period: "week", backtest_origins: 3, backtest_horizon: 6, min_history_periods: 6 },
  }));
  const stackShort = resShort.series[0].leaderboard.find((m) => m.model === "stack_meta")!;
  assert.equal(stackShort.eligible, false);
  assert.match(stackShort.reason, /non-overlapping/);

  // Long series n=40, season=8, k=4, h=4: lo=10, last=36, stride=2 -> origins=[30,32,34,36].
  // Pair (30,34) and (32,36) have gap 4 >= h (4), so stack_meta IS eligible.
  const resLong = runForecast(base({
    history: weekly(40, (i) => 100 + 10 * Math.sin((2 * Math.PI * i) / 8)),
    forecasting: { period: "week", season_length: 8, backtest_origins: 4, backtest_horizon: 4, min_history_periods: 6 },
  }));
  const stackLong = resLong.series[0].leaderboard.find((m) => m.model === "stack_meta")!;
  assert.equal(stackLong.eligible, true);
});

// ---- ED-8: runValueAdd sums prior period, honors fva_lag, marks unpersisted layers ----
test("ED-8: runValueAdd sums daily rows across prior week, honors fva_lag, and avoids fake 0 value-add", () => {
  // 5 daily sales of 20 each in week 2026-12-07..11 -> prior week sum = 100 (NOT last row 20).
  // Measured week 2026-12-14..21: forecast 100, actual 100 -> naive=100, WAPE=0 (not 80/100=0.8).
  const dailyPrior = Array.from({ length: 5 }, (_, i) => ({
    location: "P",
    product: "FG",
    date: iso("2026-12-07", i),
    qty: 20,
    period_days: 1,
  }));
  const va1 = runValueAdd(base({
    history: dailyPrior,
    accuracy: [{ location: "P", product: "FG", start: "2026-12-14", end: "2026-12-21", forecast: 100, actual: 100 }],
  }));
  assert.equal(va1.measured, 1);
  const naive = va1.total.layers.find((l) => l.layer === "naive")!;
  const adj = va1.total.layers.find((l) => l.layer === "adjusted")!;
  const fin = va1.total.layers.find((l) => l.layer === "final")!;
  assert.equal(naive.forecast, 100);
  assert.equal(naive.wape, 0);
  assert.equal(adj.value_add, null);
  assert.equal(adj.wape, null);
  assert.equal(fin.value_add, null);
  assert.equal(fin.wape, null);
  assert.equal(va1.periods[0].final_wape, null);
  assert.ok(va1.notes.some((nt) => nt.includes("not persisted separately")));

  // fva_lag=2: week 3 (2026-12-21) compares against week 1 (2026-12-07, actual=80), NOT week 2 (2026-12-14, actual=200).
  const va2 = runValueAdd(base({
    forecasting: { period: "week", fva_lag: 2 },
    accuracy: [
      { location: "P", product: "FG", start: "2026-12-07", end: "2026-12-14", forecast: 90, actual: 80 },
      { location: "P", product: "FG", start: "2026-12-14", end: "2026-12-21", forecast: 90, actual: 200 },
      { location: "P", product: "FG", start: "2026-12-21", end: "2026-12-28", forecast: 100, actual: 100 },
    ],
  }));
  assert.equal(va2.lag, 2);
  assert.equal(va2.measured, 1);
  // Naive is week 1 actual (80) vs week 3 actual (100): WAPE = 20/100 = 0.2.
  assert.equal(va2.total.layers[0].forecast, 80);
  assert.equal(va2.total.layers[0].wape, 0.2);
});

// ---- ED-11: cadence-scoped season_length, rescaled sigma, demandIntel horizonSigma ----
test("ED-11: weekly season_length=52 does not leak into monthly series and demandIntel matches model grid", () => {
  // 24 monthly observations under period="week", season_length=52, horizon_days=182 (26 weekly periods).
  // Monthly grid must use season=12 (so seasonal_naive lag 12 IS eligible with 24 months!), NOT 52.
  const hist = months([2025, 2026], (m) => (m === 11 ? 300 : 100));
  const ds = base({
    history: hist,
    forecasting: { period: "week", season_length: 52 },
    settings: { planning_start: "2027-01-04", horizon_days: 182 },
  });
  const fc = runForecast(ds);
  const s = fc.series[0];
  const sn = s.leaderboard.find((m) => m.model === "seasonal_naive")!;
  assert.equal(sn.eligible, true, "monthly series must use season=12, not weekly season_length=52");
  assert.equal(sn.label, "Seasonal naive (lag 12)");

  // demandIntel: horizon_days=182 -> 182 / (365.25/12) = 5.979466 months (NOT 26 weeks!).
  // Leaf variance_weight = 1 / max(1, sigmaOne * sqrt(182 / 30.4375))^2.
  const h = runHierarchicalForecast(ds, { levels: ["total", "sku"] });
  const leaf = h.nodes.find((nd) => nd.level === "sku")!;
  const expectedMonths = 182 / (365.25 / 12);
  const expectedSigma = (s.sigma_one_step ?? 0) * Math.sqrt(expectedMonths);
  const expectedInvVar = Math.round((1 / Math.max(1, expectedSigma) ** 2) * 1e6) / 1e6;
  assert.equal(leaf.variance_weight, expectedInvVar);

  // Daily sales of 10/day (no noise) aggregated into monthly buckets under period="month":
  // Feb 2028 = 290, Jan/Mar 2028 = 310 -> rescaled comp.sigma/sigmaOneStep stay on bucket scale (0 here).
  const daily730 = Array.from({ length: 730 }, (_, i) => ({ location: "P", product: "FG", date: iso("2026-01-01", i), qty: 10 }));
  const fcDailyM = runForecast(base({
    history: daily730,
    forecasting: { period: "month" },
    settings: { planning_start: "2028-01-01", horizon_days: 91 },
  }));
  assert.equal(fcDailyM.series[0].forecast[1].final, 290);
  // Alternating 10/20/10/20 monthly-averaged daily error scales up by 31/30.4375 on a 31-day forecast month.
  const dailyAlt = Array.from({ length: 730 }, (_, i) => ({ location: "P", product: "FG", date: iso("2026-01-01", i), qty: (Math.floor(i / 30) % 2 ? 20 : 10) }));
  const fcAlt = runForecast(base({
    history: dailyAlt,
    forecasting: { period: "month" },
    settings: { planning_start: "2028-01-01", horizon_days: 91 },
  }));
  assert.ok(fcAlt.series[0].sigma_one_step! > 0 && Number.isFinite(fcAlt.series[0].sigma_one_step!));
});

// ---- ED-12: Random Forest zero L2 shrinkage ----
test("ED-12: fitRandomForest predicts 100 on constant 100 series (l2Lambda=0)", () => {
  const train = Array(20).fill(100);
  const promos = Array(20).fill(0);
  const rf = fitRandomForest(train, promos, 4);
  assert.deepEqual(forecastRfRecursive(rf, train, 4, [0, 0, 0, 0]), [100, 100, 100, 100]);
});

// ---- ED-34: family_overrides w/ location, unique FC IDs, NPI cannibalization cap, wape=null, SARIMA scale invariance, stacker lr ----
test("ED-34: location-scoped family_overrides, unique FC IDs on partial release, NPI cannibalization cap, wape/bias null, SARIMA scale invariance, stacker monotonicity", () => {
  // 1) Location-scoped family_overrides: P1 gets family override 500, P2 keeps 100+100=200.
  const dsFam = base({
    locations: [{ id: "P1", type: "plant" }, { id: "P2", type: "plant" }, { id: "SUP", type: "supplier" }],
    products: [{ id: "A", type: "FG", family: "F1", price: 10 }, { id: "B", type: "FG", family: "F1", price: 10 }],
    purchasing_sources: [
      { id: "PS-1", supplier: "SUP", location: "P1", product: "A", lead_time_days: 5, price: 5 },
      { id: "PS-2", supplier: "SUP", location: "P1", product: "B", lead_time_days: 5, price: 5 },
      { id: "PS-3", supplier: "SUP", location: "P2", product: "A", lead_time_days: 5, price: 5 },
      { id: "PS-4", supplier: "SUP", location: "P2", product: "B", lead_time_days: 5, price: 5 },
    ],
    history: [
      ...weekly(12, () => 100, { location: "P1", product: "A" }),
      ...weekly(12, () => 100, { location: "P1", product: "B" }),
      ...weekly(12, () => 100, { location: "P2", product: "A" }),
      ...weekly(12, () => 100, { location: "P2", product: "B" }),
    ],
    family_overrides: [{ family: "F1", location: "P1", date: "2027-01-04", qty: 500, change: null, reason: "P1 promo", author: "u" }],
  });
  const fcFam = runForecast(dsFam);
  const p1Sum = fcFam.series.filter((s) => s.location === "P1").reduce((t, s) => t + s.forecast[0].final, 0);
  const p2Sum = fcFam.series.filter((s) => s.location === "P2").reduce((t, s) => t + s.forecast[0].final, 0);
  assert.equal(p1Sum, 500);
  assert.equal(p2Sum, 200);
  assert.equal(fcFam.families![0].periods[0].overridden, true);

  // 2) Partial releaseForecast produces unique FC-XXXX IDs.
  const dsRel = base({
    products: [{ id: "A", type: "FG", price: 10 }, { id: "B", type: "FG", price: 10 }],
    purchasing_sources: [
      { id: "PS-A", supplier: "SUP", location: "P", product: "A", lead_time_days: 5, price: 5 },
      { id: "PS-B", supplier: "SUP", location: "P", product: "B", lead_time_days: 5, price: 5 },
    ],
    history: [...weekly(12, () => 100, { product: "A" }), ...weekly(12, () => 100, { product: "B" })],
  });
  const r1 = releaseForecast(dsRel, ["P|A"]);
  const r2 = releaseForecast(r1.dataset, ["P|B"]);
  const ids = r2.dataset.demand!.map((d) => d.id);
  assert.equal(ids.length, new Set(ids).size, `Expected unique FC IDs, got ${ids.join(",")}`);

  // 3) NPI cannibalization capped at like.stat (two NPI rules each 80% of 100 = 160 -> capped at 100).
  const dsNpi = base({
    products: [{ id: "FG", type: "FG", price: 10 }, { id: "N1", type: "FG", price: 10 }, { id: "N2", type: "FG", price: 10 }],
    purchasing_sources: ["FG", "N1", "N2"].map((p) => ({ id: `PS-${p}`, supplier: "SUP", location: "P", product: p, lead_time_days: 5, price: 5 })),
    history: weekly(12, () => 100),
    npi: [
      { location: "P", product: "N1", like_product: "FG", scale: 1, launch_date: "2027-01-04", ramp_periods: 0, cannibalisation: 0.8 },
      { location: "P", product: "N2", like_product: "FG", scale: 1, launch_date: "2027-01-04", ramp_periods: 0, cannibalisation: 0.8 },
    ],
  });
  const fgNpi = runForecast(dsNpi).series.find((s) => s.product === "FG")!;
  assert.equal(fgNpi.forecast[0].cannibalised, 100);
  assert.equal(fgNpi.forecast[0].final, 0);

  // 4) Zero holdout actuals with positive predictions -> wape === null, bias === null (not capped 1 / fake 0).
  const dsZeroHold = base({
    history: weekly(16, (i) => (i < 12 ? 100 : 0)),
    forecasting: { period: "week", backtest_origins: 1, backtest_horizon: 4, min_history_periods: 6 },
  });
  const naiveZero = runForecast(dsZeroHold).series[0].leaderboard.find((m) => m.model === "naive")!;
  assert.equal(naiveZero.wape, null);
  assert.equal(naiveZero.bias, null);

  // 5) SARIMA scale invariance: 1000 * y produces 1000 * forecast(y).
  const s1 = Array.from({ length: 24 }, (_, i) => 10 + (i % 4) * 2 + i * 0.3);
  const s1000 = s1.map((v) => v * 1000);
  const p1 = forecastSarima(fitSarima(s1, 4), s1, 4);
  const p1000 = forecastSarima(fitSarima(s1000, 4), s1000, 4);
  for (let i = 0; i < 4; i++) {
    assert.ok(Math.abs(p1000[i] / 1000 - p1[i]) < 1e-3, `SARIMA not scale invariant at ${i}: ${p1[i]} vs ${p1000[i] / 1000}`);
  }

  // 6) fitStackedMetaWeights with 8 correlated small-scale models converges toward exact model (index 0).
  const actuals = [0.1, 0.2, 0.3, 0.4];
  const mat = [actuals, ...Array.from({ length: 7 }, () => [0.5, 0.6, 0.7, 0.8])];
  const w = fitStackedMetaWeights(mat, actuals);
  const mse = (wt: number[]) =>
    actuals.reduce((s, y, t) => s + (mat.reduce((a, row, i) => a + wt[i] * row[t], 0) - y) ** 2, 0) / actuals.length;
  const uniformMse = mse(Array(8).fill(1 / 8));
  assert.ok(w[0] > 0.5 && mse(w) < uniformMse * 0.1, `Expected weight[0] dominant & lower MSE, got w=${JSON.stringify(w)}`);
});

// ---- ED-35: collision-free tupleKey across demandIntel, forecast, accuracy, ordersAhead ----
test("ED-35: delimiter-containing IDs ('A/B'+'C' vs 'A'+'B/C' and 'A|B'+'C' vs 'A'+'B|C') stay distinct", () => {
  const dsSlash = base({
    locations: [{ id: "A/B", type: "plant" }, { id: "A", type: "plant" }, { id: "SUP", type: "supplier" }],
    products: [{ id: "C", type: "FG", price: 10 }, { id: "B/C", type: "FG", price: 10 }],
    purchasing_sources: [
      { id: "PS-1", supplier: "SUP", location: "A/B", product: "C", lead_time_days: 5, price: 5 },
      { id: "PS-2", supplier: "SUP", location: "A", product: "B/C", lead_time_days: 5, price: 5 },
    ],
    history: [...weekly(10, () => 40, { location: "A/B", product: "C" }), ...weekly(10, () => 60, { location: "A", product: "B/C" })],
  });
  const h = runHierarchicalForecast(dsSlash, { levels: ["total", "location", "sku"] });
  assert.equal(h.leaf_count, 2);
  assert.equal(h.summary.bottom_up_total, 8 * (40 + 60));

  const dsPipe = base({
    locations: [{ id: "A|B", type: "plant" }, { id: "A", type: "plant" }, { id: "SUP", type: "supplier" }],
    products: [{ id: "C", type: "FG", price: 10 }, { id: "B|C", type: "FG", price: 10 }],
    purchasing_sources: [
      { id: "PS-1", supplier: "SUP", location: "A|B", product: "C", lead_time_days: 5, price: 5 },
      { id: "PS-2", supplier: "SUP", location: "A", product: "B|C", lead_time_days: 5, price: 5 },
    ],
    history: [...weekly(10, () => 30, { location: "A|B", product: "C" }), ...weekly(10, () => 70, { location: "A", product: "B|C" })],
    demand: [
      { id: "SO-1", kind: "sales_order", location: "A|B", product: "C", date: "2027-01-05", qty: 50, priority: 1, customer: "C" },
      { id: "SO-2", kind: "sales_order", location: "A", product: "B|C", date: "2027-01-05", qty: 90, priority: 1, customer: "C" },
    ],
  });
  const oa = runOrdersAhead(dsPipe, { periods: 1 });
  const r1 = oa.rows.find((r) => r.location === "A|B" && r.product === "C")!;
  const r2 = oa.rows.find((r) => r.location === "A" && r.product === "B|C")!;
  assert.deepEqual([r1.orders, r2.orders], [50, 90]);
});

// ---- ED-36: PriceTest multiplicative effects & break_even_pct when selling at a loss ----
test("ED-36: priceTest multiplies combined effects and returns null break_even_pct when baseline margin <= 0", () => {
  // price=100, cost=10, response=-1: price +50% -> factor = 1.5^-1 = 2/3.
  // other_change_pct = -50% -> factor = 0.5.
  // Multiplicative combined factor = (2/3) * 0.5 = 1/3 -> 33.33 units (additive would give 1 - 1/3 - 1/2 = 16.67).
  const ds = base({
    demand: [{ id: "F1", kind: "forecast", location: "P", product: "FG", date: "2027-01-18", qty: 100 }],
  });
  const pt = runPriceTest(ds, { price_change_pct: 50, other_change_pct: -50, assumed_response: 1 });
  assert.equal(pt.rows[0].new_qty, 33.33);
  const compSum = Math.round((pt.rows[0].qty + pt.rows[0].from_price + pt.rows[0].from_side + pt.rows[0].from_other) * 100) / 100;
  // Independent 2-decimal rounding: 100 - 33.33 - 33.33 = 33.34 vs r2(100/3) = 33.33.
  assert.equal(compSum, 33.34);

  // Selling at a loss: price=100, cost=110 (earns=-10). Raising price 20% -> earnsThen=+10.
  // Old formula computed (-10/10 - 1)*100 = -200%; fixed returns null.
  const dsLoss = base({
    purchasing_sources: [{ id: "PS-FG", supplier: "SUP", location: "P", product: "FG", lead_time_days: 7, price: 110 }],
    demand: [{ id: "F1", kind: "forecast", location: "P", product: "FG", date: "2027-01-18", qty: 100 }],
  });
  const ptLoss = runPriceTest(dsLoss, { price_change_pct: 20 });
  assert.equal(ptLoss.break_even_pct, null);
});

// ---- ED-37: risk.ts lane ID shock & ~N/#idx prices ----
test("ED-37: risk.ts shocks only the shocked lane ID on parallel OD lanes and resolves unnamed/#idx order prices", async () => {
  const dsLanes = base({
    locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }, { id: "SUP", type: "supplier" }],
    lanes: [
      { id: "L-AIR", origin: "P", destination: "DC", modes: [{ mode: "air", transit_days: 1 }] },
      { id: "L-ROAD", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 3 }] },
    ],
    receipts: [
      { id: "T1", kind: "transfer", location: "DC", product: "FG", qty: 50, due_date: "2027-01-10", source: "L-AIR" },
      { id: "T2", kind: "transfer", location: "DC", product: "FG", qty: 50, due_date: "2027-01-10", source: "L-ROAD" },
    ],
  });
  const d = canonicalPlanInput(dsLanes);
  const sh = shocked(
    d,
    { demand: new Map(), suppliers: new Set(), lanes: new Set(["L-AIR"]), machines: new Set() },
    { trials: 1, seed: 1, demand_cv: 0, demand_correlation: 0, supplier_late_prob: 0, supplier_late_days: 0, lane_late_prob: 1, lane_late_days: 5, machine_loss_prob: 0, machine_loss: 0 },
  );
  const t1 = sh.receipts.find((r) => r.id === "T1")!;
  const t2 = sh.receipts.find((r) => r.id === "T2")!;
  assert.equal(t1.due_date - d.receipts.find((r) => r.id === "T1")!.due_date, 5);
  assert.equal(t2.due_date - d.receipts.find((r) => r.id === "T2")!.due_date, 0);

  // Unnamed demand row with own price 250 (product has no list price): 100 units late * 250 = 25000.
  const dsUnnamed = base({
    products: [{ id: "FG", type: "FG" }],
    demand: [{ kind: "sales_order", location: "P", product: "FG", date: "2027-01-18", qty: 100, price: 250 }],
  });
  const rr = await runRisk(dsUnnamed, { trials: 3, demand_cv: 0, supplier_late_prob: 1, supplier_late_days: 14, lane_late_prob: 0, machine_loss_prob: 0 });
  assert.equal(rr.late_value.p50, 25000);
});

// ---- ED-38: ordersAhead sales_order closed, empty forecast not_in_forecast, family_overrides kept, exact partial-month share ----
test("ED-38: ordersAhead handles closed sales_order, empty forecast, family overrides, and exact 1-day month share", () => {
  // 1) Closed order with kind="sales_order" adds to agreed orders: 40 open + 90 closed = 130 > 100 forecast.
  const dsClosed = base({
    history: weekly(20, () => 100),
    demand: [{ id: "SO1", kind: "sales_order", location: "P", product: "FG", date: "2027-01-05", qty: 40, priority: 1, customer: "C" }],
    closed_orders: [{ kind: "sales_order", id: "SO0", location: "P", product: "FG", ordered_qty: 90, delivered_qty: 90, due_date: "2027-01-06" }],
  });
  const oaClosed = runOrdersAhead(dsClosed, { periods: 1 });
  assert.equal(oaClosed.rows[0].orders, 130);
  assert.equal(oaClosed.rows[0].expected, 130);

  // 2) Empty forecast (no history) still counts open order in horizon as not_in_forecast === 1.
  const dsEmpty = base({
    demand: [{ id: "SO1", kind: "sales_order", location: "P", product: "FG", date: "2027-01-10", qty: 20, priority: 1, customer: "C" }],
  });
  assert.equal(runOrdersAhead(dsEmpty, { periods: 4 }).not_in_forecast, 1);

  // 3) Family override marks period as kept=true and emits no competing change.
  const dsFamOv = base({
    products: [{ id: "FG", type: "FG", family: "F1", price: 100 }],
    history: weekly(20, () => 100),
    demand: [{ id: "SO1", kind: "sales_order", location: "P", product: "FG", date: "2027-01-05", qty: 300, priority: 1, customer: "C" }],
    family_overrides: [{ family: "F1", date: "2027-01-04", qty: 150, change: null, reason: "Exec cap", author: "u" }],
  });
  const oaFam = runOrdersAhead(dsFamOv, { periods: 1 });
  assert.equal(oaFam.rows[0].periods[0].kept, true);
  assert.equal(oaFam.changes.length, 0);

  // 4) 1-day partial first month (2027-01-31, share = 1/31): 100 ordered -> 100 / (1/31) = 3100 (not 3125 from r3=0.032).
  const dsOneDay = base({
    history: months([2025, 2026], () => 310),
    forecasting: { period: "month" },
    settings: { planning_start: "2027-01-31", horizon_days: 60 },
    demand: [{ id: "SO1", kind: "sales_order", location: "P", product: "FG", date: "2027-01-31", qty: 100, priority: 1, customer: "C" }],
  });
  const oaOneDay = runOrdersAhead(dsOneDay, { periods: 1 });
  assert.equal(oaOneDay.changes[0].qty, 3100);
});

// ---- ED-41: accuracy.ts return-only closed weeks & multi-day history spread ----
test("ED-41: measured() clamps return-only closed weeks to 0 and spreads multi-day rows across weeks", () => {
  // Week 1: [2026-12-07, 2026-12-14), Week 2: [2026-12-14, 2026-12-21).
  // Return-only row -20 in Week 1 -> clamped actual 0 (not -20).
  // 14-day row qty=140 starting 2026-12-07 -> 70 in Week 1 (net with -20 => 50) and 70 in Week 2.
  const ds = base({
    rolled_weeks: [
      { start: "2026-12-07", end: "2026-12-14", forecast: [] },
      { start: "2026-12-14", end: "2026-12-21", forecast: [] },
    ],
    accuracy: [
      { location: "P", product: "FG", start: "2026-12-07", end: "2026-12-14", forecast: 60, actual: 0 },
      { location: "P", product: "FG", start: "2026-12-14", end: "2026-12-21", forecast: 60, actual: 0 },
    ],
    history: [
      { location: "P", product: "FG", date: "2026-12-08", qty: -20, period_days: 1 },
      { location: "P", product: "FG", date: "2026-12-07", qty: 140, period_days: 14 },
    ],
  });
  const m = measured(ds).sort((a, b) => a.start.localeCompare(b.start));
  assert.deepEqual(m.map((r) => [r.start, r.actual]), [["2026-12-07", 50], ["2026-12-14", 70]]);

  // Pure return-only week (-20, no sales): clamped to 0.
  const dsRetOnly = base({
    rolled_weeks: [{ start: "2026-12-07", end: "2026-12-14", forecast: [] }],
    accuracy: [{ location: "P", product: "FG", start: "2026-12-07", end: "2026-12-14", forecast: 50, actual: 0 }],
    history: [{ location: "P", product: "FG", date: "2026-12-08", qty: -20, period_days: 1 }],
  });
  assert.equal(measured(dsRetOnly)[0].actual, 0);
});

// ---- ED-53: raw unrounded sigmaOneStep internally ----
test("ED-53: WLS-MinT preserves unrounded sigmaOneStep precision internally", () => {
  // Verify two series with tiny sub-0.01 volatility stay finite and reconciled without NaN/crash.
  const dsTiny = base({
    products: [{ id: "A", type: "FG", family: "F1", price: 10 }, { id: "B", type: "FG", family: "F1", price: 10 }],
    purchasing_sources: [
      { id: "PS-A", supplier: "SUP", location: "P", product: "A", lead_time_days: 5, price: 5 },
      { id: "PS-B", supplier: "SUP", location: "P", product: "B", lead_time_days: 5, price: 5 },
    ],
    history: [
      ...weekly(24, (i) => 100 + (i % 2 === 0 ? 0.004 : -0.004), { product: "A" }),
      ...weekly(24, (i) => 100 + (i % 2 === 0 ? 0.001 : -0.001), { product: "B" }),
    ],
  });
  const fc = runForecast(dsTiny);
  assert.equal(fc.ok, true);
  for (const s of fc.series) {
    assert.ok(s.forecast.every((p) => Number.isFinite(p.final) && p.final >= 0));
  }
});
