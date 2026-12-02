import test from "node:test";
import assert from "node:assert/strict";
import { getExample, FORECAST_MODELS } from "../server/examples.ts";
import { runForecast } from "../server/engine/forecast.ts";
import {
  fitGbdt,
  fitRandomForest,
  fitRidgeLagMl,
  fitSarima,
  fitStackedMetaWeights,
  fitStlEts,
  fitTheta,
  forecastGbdtRecursive,
  forecastRfRecursive,
  forecastRidgeLagRecursive,
  forecastSarima,
  forecastStlEts,
  forecastTheta,
} from "../server/engine/mlForecast.ts";

test("Phase 6.1: All 19 statistical, intermittent, ML, and ensemble models register & compete on real dataset", () => {
  assert.equal(FORECAST_MODELS.models.length, 19, "Catalog registers all 19 models");
  const ds = getExample("kitchenware_network")!;
  const fc = runForecast(ds);
  assert.equal(fc.ok, true);
  assert.ok(fc.series.length > 0);

  const first = fc.series[0];
  assert.equal(first.leaderboard.length, 19, "Every series evaluates all 19 models");
  const ids = new Set(first.leaderboard.map((m) => m.model));
  for (const reqId of ["theta", "sarima", "stl_ets", "hw_mult", "gbdt_ml", "rf_ml", "ridge_lag_ml", "stack_meta"]) {
    assert.ok(ids.has(reqId as never), `Missing model ${reqId} in leaderboard`);
  }

  // ML models must be eligible on Kaveri Kitchenware's multi-period history
  const gbdt = first.leaderboard.find((m) => m.model === "gbdt_ml")!;
  const rf = first.leaderboard.find((m) => m.model === "rf_ml")!;
  const ridge = first.leaderboard.find((m) => m.model === "ridge_lag_ml")!;
  const stack = first.leaderboard.find((m) => m.model === "stack_meta")!;
  assert.equal(gbdt.eligible, true, "GBDT ML must be eligible");
  assert.equal(rf.eligible, true, "Random Forest ML must be eligible");
  assert.equal(ridge.eligible, true, "Ridge Lag ML must be eligible");
  assert.equal(stack.eligible, true, "CV-Stacked Meta-Ensemble must be eligible");
});

test("Phase 6.1: GBDT split-gain feature importance sums to ~1.0 and ML models beat Naive on nonlinear seasonal series", () => {
  // Construct 40-week nonlinear seasonal + promo + trend series
  const series: number[] = [];
  const promos: number[] = [];
  for (let t = 0; t < 40; t++) {
    const seasonal = 35 * Math.sin((2 * Math.PI * t) / 8) + 20 * Math.cos((2 * Math.PI * t) / 4);
    const promo = t % 7 === 0 ? 1 : 0;
    const val = Math.round(200 + 2.2 * t + seasonal + promo * 45);
    series.push(Math.max(10, val));
    promos.push(promo);
  }

  const train = series.slice(0, 32);
  const testActual = series.slice(32);
  const trainPromos = promos.slice(0, 32);
  const testPromos = promos.slice(32);

  const gbdt = fitGbdt(train, trainPromos, 8);
  const sumImp = gbdt.featureImportances.reduce((s, f) => s + f.importance, 0);
  assert.ok(Math.abs(sumImp - 1.0) <= 0.02, `Feature importances must sum to ~1.0 (got ${sumImp})`);

  const gbdtPred = forecastGbdtRecursive(gbdt, train, 8, testPromos);
  const rfPred = forecastRfRecursive(fitRandomForest(train, trainPromos, 8), train, 8, testPromos);
  const ridgePred = forecastRidgeLagRecursive(fitRidgeLagMl(train, trainPromos, 8), train, 8, testPromos);
  const thetaPred = forecastTheta(fitTheta(train), 8);
  const sarimaPred = forecastSarima(fitSarima(train, 8), train, 8);
  const stlPred = forecastStlEts(fitStlEts(train, 8), train.length, 8);

  const mae = (pred: number[]) => pred.reduce((s, p, i) => s + Math.abs(p - testActual[i]), 0) / testActual.length;
  const naiveMae = mae(new Array(8).fill(train[train.length - 1]));

  assert.ok(mae(ridgePred) < naiveMae, `Ridge Lag ML (${mae(ridgePred).toFixed(1)}) should beat Naive (${naiveMae.toFixed(1)})`);
  assert.ok(mae(gbdtPred) < naiveMae, `GBDT ML (${mae(gbdtPred).toFixed(1)}) should beat Naive (${naiveMae.toFixed(1)})`);
  assert.ok(mae(stlPred) < naiveMae, `STL-ETS (${mae(stlPred).toFixed(1)}) should beat Naive (${naiveMae.toFixed(1)})`);
  assert.ok(rfPred.every((x) => Number.isFinite(x) && x >= 0));
  assert.ok(thetaPred.every((x) => Number.isFinite(x) && x >= 0));
  assert.ok(sarimaPred.every((x) => Number.isFinite(x) && x >= 0));

  // Verify CV-Stacked Meta weights stay on simplex (non-negative, sum to 1)
  const w = fitStackedMetaWeights([gbdtPred, ridgePred, stlPred], testActual);
  assert.equal(w.length, 3);
  assert.ok(w.every((x) => x >= -1e-6), "Weights non-negative");
  assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-4, "Weights sum to 1");
});
