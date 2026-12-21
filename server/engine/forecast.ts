/**
 * Demand Planning Engine:
 *  - Event, promotion, stockout & MAD outlier cleansing
 *  - Causal event lift estimation (measured from past events, applied to future events)
 *  - 11-model rolling-origin statistical & causal regression competition
 *    (Naive, Seasonal Naive, MA-4, SES, Damped Holt, Holt-Winters, Croston, SBA, TSB,
 *     OLS Causal Regression, Inverse-WAPE Combination Ensemble)
 *  - WLS-MinT (Variance-Scaled Minimum Trace) Optimal Hierarchical Reconciliation
 *    across Product Families + Top-Down Locked-Override Disaggregation
 *  - Forecast Value Added (FVA) & Tracking Signals
 */
import { addDays, sellingPriceOf, validateDataset } from "./core.ts";
import { memoizeEngine } from "./cache.ts";
import {
  fitGbdt,
  fitHoltWintersMultiplicative,
  fitRandomForest,
  fitRidgeLagMl,
  fitSarima,
  fitStackedMetaWeights,
  fitStlEts,
  fitTheta,
  forecastGbdtRecursive,
  forecastHoltWintersMultiplicative,
  forecastRfRecursive,
  forecastRidgeLagRecursive,
  forecastSarima,
  forecastStlEts,
  forecastTheta,
  type MlFeatureImportance,
} from "./mlForecast.ts";
import type {
  Dataset,
  ForecastPoint,
  ForecastResult,
  ForecastSeries,
  ValueAdd,
} from "../types.ts";

type ForecastModelId = ForecastSeries["leaderboard"][number]["model"];
type FamilyPlan = NonNullable<ForecastResult["families"]>[number];

interface ModelEval {
  model: ForecastModelId;
  label: string;
  family: string;
  eligible: boolean;
  reason: string;
  mae: number | null;
  rmse: number | null;
  mase: number | null;
  wape: number | null;
  bias: number | null;
  absErr: number;
  signedErr: number;
  backtestPreds: number[];
  forecastFuture: (steps: number) => number[];
}

function medianOf(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function fitSesAlpha(train: number[]): { alpha: number; level: number } {
  if (train.length === 0) return { alpha: 0.3, level: 0 };
  if (train.length < 3) return { alpha: 0.3, level: train[train.length - 1] };
  let bestAlpha = 0.3;
  let bestErr = Infinity;
  let bestLevel = train[train.length - 1];
  for (const alpha of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
    let lvl = train[0];
    let err = 0;
    for (let i = 1; i < train.length; i++) {
      err += Math.abs(train[i] - lvl);
      lvl = alpha * train[i] + (1 - alpha) * lvl;
    }
    if (err < bestErr) {
      bestErr = err;
      bestAlpha = alpha;
      bestLevel = lvl;
    }
  }
  return { alpha: bestAlpha, level: bestLevel };
}

function fitHoltDamped(train: number[]): { level: number; trend: number; phi: number } {
  const phi = 0.85;
  if (train.length < 3) return { level: train[train.length - 1] ?? 0, trend: 0, phi };
  let bestErr = Infinity;
  let bestState = { level: train[train.length - 1], trend: 0, phi };
  for (const alpha of [0.2, 0.4, 0.6]) {
    for (const beta of [0.1, 0.25]) {
      let l = train[0];
      let b = train[1] - train[0];
      let err = 0;
      for (let i = 1; i < train.length; i++) {
        const pred = Math.max(0, l + phi * b);
        err += Math.abs(train[i] - pred);
        const nextL = alpha * train[i] + (1 - alpha) * (l + phi * b);
        const nextB = beta * (nextL - l) + (1 - beta) * phi * b;
        l = nextL;
        b = nextB;
      }
      if (err < bestErr) {
        bestErr = err;
        bestState = { level: Math.max(0, l), trend: b, phi };
      }
    }
  }
  return bestState;
}

function forecastHoltDamped(state: { level: number; trend: number; phi: number }, steps: number): number[] {
  const out: number[] = [];
  let dampSum = 0;
  for (let h = 1; h <= steps; h++) {
    dampSum += Math.pow(state.phi, h);
    out.push(Math.max(0, state.level + dampSum * state.trend));
  }
  return out;
}

export function fitHoltWintersAdditive(train: number[], s: number): { level: number; trend: number; seasonals: number[]; s: number } {
  const alpha = 0.3;
  const beta = 0.1;
  const gamma = 0.25;
  const firstSeasonMean = train.slice(0, s).reduce((a, b) => a + b, 0) / s;
  const secondSeasonMean = train.slice(s, 2 * s).reduce((a, b) => a + b, 0) / s;
  let level = firstSeasonMean;
  let trend = (secondSeasonMean - firstSeasonMean) / s;
  const seasonals = new Array(s).fill(0);
  for (let i = 0; i < s; i++) {
    seasonals[i] = train[i] - firstSeasonMean;
  }
  for (let t = s; t < train.length; t++) {
    const idx = t % s;
    const prevS = seasonals[idx];
    const nextL = alpha * (train[t] - prevS) + (1 - alpha) * (level + trend);
    const nextT = beta * (nextL - level) + (1 - beta) * trend;
    seasonals[idx] = gamma * (train[t] - nextL) + (1 - gamma) * prevS;
    level = nextL;
    trend = nextT;
  }
  return { level, trend, seasonals, s };
}

export function forecastHoltWintersAdditive(
  state: { level: number; trend: number; seasonals: number[]; s: number },
  trainLen: number,
  steps: number,
): number[] {
  const out: number[] = [];
  for (let h = 1; h <= steps; h++) {
    const idx = (trainLen + h - 1) % state.s;
    out.push(Math.max(0, state.level + h * state.trend + state.seasonals[idx]));
  }
  return out;
}

function fitCroston(train: number[], sba: boolean): number {
  const alpha = 0.2;
  let z = 0;
  let p = 1;
  let q = 1;
  let initialized = false;
  for (const x of train) {
    if (x > 0) {
      if (!initialized) {
        z = x;
        p = q;
        initialized = true;
      } else {
        z = alpha * x + (1 - alpha) * z;
        p = alpha * q + (1 - alpha) * p;
      }
      q = 1;
    } else {
      q += 1;
    }
  }
  if (!initialized || p <= 0) return 0;
  return Math.max(0, (sba ? 1 - alpha / 2 : 1) * (z / p));
}

/** Teunter-Syntetos-Babai (TSB) intermittent demand model (tracks demand probability directly). */
function fitTsb(train: number[]): number {
  const alphaD = 0.2;
  const alphaP = 0.2;
  let z = 0;
  let p = 0;
  let init = false;
  for (const x of train) {
    const occ = x > 0 ? 1 : 0;
    if (!init) {
      if (x > 0) {
        z = x;
        p = 0.5;
        init = true;
      }
    } else {
      p = alphaP * occ + (1 - alphaP) * p;
      if (x > 0) z = alphaD * x + (1 - alphaD) * z;
    }
  }
  return Math.max(0, p * z);
}

/**
 * Small Ridge-regularized OLS solver (Gaussian elimination with partial pivoting)
 * for Causal Trend + Fourier Harmonic + Event Indicator Regression.
 */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) continue;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const div = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map((row) => (Number.isFinite(row[n]) ? row[n] : 0));
}

function fitCausalHarmonicRegression(
  trainY: number[],
  trainPromo: number[],
  periodLen: number,
): (tIdx: number, promoFlag: number) => number {
  const n = trainY.length;
  if (n < 4) {
    const avg = n > 0 ? trainY.reduce((s, x) => s + x, 0) / n : 0;
    return () => avg;
  }
  const hasSeasonal = periodLen >= 4 && n >= periodLen;
  const hasPromo = trainPromo.some((p) => p > 0) && trainPromo.some((p) => p === 0);
  const feat = (t: number, promo: number): number[] => {
    const f = [1, t / Math.max(1, n)];
    if (hasSeasonal) {
      const ang = (2 * Math.PI * t) / periodLen;
      f.push(Math.sin(ang), Math.cos(ang));
    }
    if (hasPromo) f.push(promo);
    return f;
  };
  const p = feat(0, 0).length;
  const XtX: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xty: number[] = new Array(p).fill(0);
  for (let t = 0; t < n; t++) {
    const x = feat(t, trainPromo[t] ?? 0);
    for (let i = 0; i < p; i++) {
      Xty[i] += x[i] * trainY[t];
      for (let j = 0; j < p; j++) XtX[i][j] += x[i] * x[j];
    }
  }
  // Small L2 ridge penalty on non-intercept weights for stability
  for (let i = 1; i < p; i++) XtX[i][i] += 0.25;
  const beta = solveLinearSystem(XtX, Xty);
  return (tIdx: number, promoFlag: number) => {
    const x = feat(tIdx, promoFlag);
    let y = 0;
    for (let i = 0; i < p; i++) y += beta[i] * x[i];
    return Math.max(0, y);
  };
}

function evaluateCandidateModel(
  model: ForecastModelId,
  label: string,
  family: string,
  vals: number[],
  holdoutStart: number,
  inSampleNaiveMae: number,
  eligible: boolean,
  reason: string,
  predictOneStep: (train: number[], stepIdx: number) => number,
  predictFuture: (allVals: number[], steps: number) => number[],
): ModelEval {
  if (!eligible) {
    return {
      model,
      label,
      family,
      eligible: false,
      reason,
      mae: null,
      rmse: null,
      mase: null,
      wape: null,
      bias: null,
      absErr: Infinity,
      signedErr: 0,
      backtestPreds: [],
      forecastFuture: () => [],
    };
  }
  const backtestPreds: number[] = [];
  let absErr = 0;
  let sqErr = 0;
  let signedErr = 0;
  let actualSum = 0;
  const count = Math.max(1, vals.length - holdoutStart);
  for (let i = holdoutStart; i < vals.length; i++) {
    const train = vals.slice(0, i);
    const pred = Math.max(0, predictOneStep(train, i));
    backtestPreds.push(pred);
    const act = vals[i];
    const diff = pred - act;
    absErr += Math.abs(diff);
    sqErr += diff * diff;
    signedErr += diff;
    actualSum += act;
  }
  const mae = absErr / count;
  const rmse = Math.sqrt(sqErr / count);
  const wape = actualSum > 0 ? absErr / actualSum : mae > 0 ? 1 : 0;
  const bias = actualSum > 0 ? signedErr / actualSum : 0;
  const mase = inSampleNaiveMae > 1e-6 ? mae / inSampleNaiveMae : 1;
  return {
    model,
    label,
    family,
    eligible: true,
    reason: "",
    mae: Math.round(mae * 100) / 100,
    rmse: Math.round(rmse * 100) / 100,
    mase: Math.round(mase * 100) / 100,
    wape: Math.round(wape * 1000) / 1000,
    bias: Math.round(bias * 1000) / 1000,
    absErr,
    signedErr,
    backtestPreds,
    forecastFuture: (steps: number) => predictFuture(vals, steps),
  };
}

/** Compete all eligible models on a cleaned numeric series and return leaderboard + champion + future stats. */
function runModelCompetition(
  vals: number[],
  promoFlags: number[],
  period: "week" | "month",
  seasonLength: number,
  horizonSteps: number,
) {
  const n = vals.length;
  const mean = n > 0 ? vals.reduce((s, x) => s + x, 0) / n : 0;
  const variance = n > 1 ? vals.reduce((s, x) => s + (x - mean) ** 2, 0) / n : 0;
  const sd = Math.sqrt(variance);
  const zeros = vals.filter((v) => v <= 0).length;
  const zeroRate = n > 0 ? zeros / n : 0;
  const adi = zeroRate < 1 ? 1 / Math.max(0.01, 1 - zeroRate) : 99;
  const intermittent = adi >= 1.32 && zeros > 0;

  const holdoutLen = n >= 6 ? Math.min(8, Math.max(2, Math.floor(n / 3))) : Math.max(1, n - 1);
  const holdoutStart = Math.max(1, n - holdoutLen);
  let naiveScaleSum = 0;
  for (let i = 1; i < holdoutStart; i++) naiveScaleSum += Math.abs(vals[i] - vals[i - 1]);
  const inSampleNaiveMae = holdoutStart > 1 ? naiveScaleSum / (holdoutStart - 1) : Math.max(1, sd);

  const hwSeason =
    n >= 2 * seasonLength + holdoutLen
      ? seasonLength
      : period === "week" && n >= 26
        ? 13
        : n >= 10
          ? 4
          : 0;
  const sNaiveLag = n >= seasonLength + holdoutLen ? seasonLength : hwSeason;

  const baseCandidates: ModelEval[] = [
    evaluateCandidateModel(
      "naive",
      "Naive (last period)",
      "baseline",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 2,
      n >= 2 ? "" : "Needs at least 2 periods",
      (tr) => tr[tr.length - 1] ?? 0,
      (all, steps) => new Array(steps).fill(all[all.length - 1] ?? 0),
    ),
    evaluateCandidateModel(
      "seasonal_naive",
      `Seasonal naive (lag ${sNaiveLag || seasonLength})`,
      "baseline",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      sNaiveLag > 0 && holdoutStart >= sNaiveLag,
      sNaiveLag > 0 && holdoutStart >= sNaiveLag ? "" : `Needs at least ${sNaiveLag || seasonLength} training periods`,
      (tr) => tr[tr.length - sNaiveLag] ?? tr[tr.length - 1] ?? 0,
      (all, steps) =>
        Array.from({ length: steps }, (_, h) => all[all.length - sNaiveLag + (h % sNaiveLag)] ?? all[all.length - 1] ?? 0),
    ),
    evaluateCandidateModel(
      "moving_average",
      "Moving average (4-period)",
      "smoothing",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 4,
      n >= 4 ? "" : "Needs at least 4 periods",
      (tr) => {
        const w = tr.slice(-Math.min(4, tr.length));
        return w.reduce((s, x) => s + x, 0) / Math.max(1, w.length);
      },
      (all, steps) => {
        const w = all.slice(-Math.min(4, all.length));
        const avg = w.reduce((s, x) => s + x, 0) / Math.max(1, w.length);
        return new Array(steps).fill(avg);
      },
    ),
    evaluateCandidateModel(
      "ses",
      "Simple exponential smoothing",
      "smoothing",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 3,
      n >= 3 ? "" : "Needs at least 3 periods",
      (tr) => fitSesAlpha(tr).level,
      (all, steps) => new Array(steps).fill(fitSesAlpha(all).level),
    ),
    evaluateCandidateModel(
      "holt_damped",
      "Holt damped trend",
      "trend",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 5 && !intermittent,
      intermittent ? "Intermittent series" : n >= 5 ? "" : "Needs at least 5 periods",
      (tr) => forecastHoltDamped(fitHoltDamped(tr), 1)[0],
      (all, steps) => forecastHoltDamped(fitHoltDamped(all), steps),
    ),
    evaluateCandidateModel(
      "holt_winters",
      `Holt-Winters additive (s=${hwSeason || seasonLength})`,
      "seasonal",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      hwSeason > 0 && holdoutStart >= 2 * hwSeason && !intermittent,
      intermittent
        ? "Intermittent series"
        : hwSeason > 0 && holdoutStart >= 2 * hwSeason
          ? ""
          : `Needs at least ${2 * (hwSeason || seasonLength)} training periods`,
      (tr) => forecastHoltWintersAdditive(fitHoltWintersAdditive(tr, hwSeason), tr.length, 1)[0],
      (all, steps) => forecastHoltWintersAdditive(fitHoltWintersAdditive(all, hwSeason), all.length, steps),
    ),
    evaluateCandidateModel(
      "regression",
      "Causal trend + harmonic regression",
      "causal",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 6 && !intermittent,
      intermittent ? "Intermittent series" : n >= 6 ? "" : "Needs at least 6 periods",
      (tr, idx) => {
        const fn = fitCausalHarmonicRegression(tr, promoFlags.slice(0, tr.length), hwSeason || 4);
        return fn(idx, promoFlags[idx] ?? 0);
      },
      (all, steps) => {
        const fn = fitCausalHarmonicRegression(all, promoFlags.slice(0, all.length), hwSeason || 4);
        return Array.from({ length: steps }, (_, h) => fn(all.length + h, 0));
      },
    ),
    evaluateCandidateModel(
      "croston",
      "Croston (intermittent)",
      "intermittent",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 4 && zeros > 0,
      zeros > 0 ? (n >= 4 ? "" : "Needs at least 4 periods") : "No zero-demand periods",
      (tr) => fitCroston(tr, false),
      (all, steps) => new Array(steps).fill(fitCroston(all, false)),
    ),
    evaluateCandidateModel(
      "sba",
      "Croston-SBA (unbiased intermittent)",
      "intermittent",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 4 && zeros > 0,
      zeros > 0 ? (n >= 4 ? "" : "Needs at least 4 periods") : "No zero-demand periods",
      (tr) => fitCroston(tr, true),
      (all, steps) => new Array(steps).fill(fitCroston(all, true)),
    ),
    evaluateCandidateModel(
      "theta",
      "Theta method (M3/M4)",
      "statistical",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 5 && !intermittent,
      intermittent ? "Intermittent series" : n >= 5 ? "" : "Needs at least 5 periods",
      (tr) => forecastTheta(fitTheta(tr), 1)[0],
      (all, steps) => forecastTheta(fitTheta(all), steps),
    ),
    evaluateCandidateModel(
      "sarima",
      `Seasonal AR / SARIMA (s=${hwSeason || 4})`,
      "statistical",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 8 && !intermittent,
      intermittent ? "Intermittent series" : n >= 8 ? "" : "Needs at least 8 periods",
      (tr) => forecastSarima(fitSarima(tr, hwSeason || 4), tr, 1)[0],
      (all, steps) => forecastSarima(fitSarima(all, hwSeason || 4), all, steps),
    ),
    evaluateCandidateModel(
      "stl_ets",
      `STL decomposition + ETS (s=${hwSeason || 4})`,
      "seasonal",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      hwSeason > 0 && holdoutStart >= 2 * hwSeason && !intermittent,
      intermittent
        ? "Intermittent series"
        : hwSeason > 0 && holdoutStart >= 2 * hwSeason
          ? ""
          : `Needs at least ${2 * (hwSeason || seasonLength)} training periods`,
      (tr) => forecastStlEts(fitStlEts(tr, hwSeason), tr.length, 1)[0],
      (all, steps) => forecastStlEts(fitStlEts(all, hwSeason), all.length, steps),
    ),
    evaluateCandidateModel(
      "hw_mult",
      `Holt-Winters multiplicative (s=${hwSeason || seasonLength})`,
      "seasonal",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      hwSeason > 0 && holdoutStart >= 2 * hwSeason && !intermittent && vals.every((v) => v > 0),
      intermittent
        ? "Intermittent series"
        : !vals.every((v) => v > 0)
          ? "Requires strictly positive demand"
          : hwSeason > 0 && holdoutStart >= 2 * hwSeason
            ? ""
            : `Needs at least ${2 * (hwSeason || seasonLength)} training periods`,
      (tr) => forecastHoltWintersMultiplicative(fitHoltWintersMultiplicative(tr, hwSeason), tr.length, 1)[0],
      (all, steps) => forecastHoltWintersMultiplicative(fitHoltWintersMultiplicative(all, hwSeason), all.length, steps),
    ),
    evaluateCandidateModel(
      "gbdt_ml",
      "Gradient Boosted Trees (GBDT ML)",
      "ml",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 10,
      n >= 10 ? "" : "Needs at least 10 periods for lag tree features",
      (tr, idx) => {
        const m = fitGbdt(tr, promoFlags.slice(0, tr.length), hwSeason || 4);
        return forecastGbdtRecursive(m, tr, 1, [promoFlags[idx] ?? 0])[0];
      },
      (all, steps) => {
        const m = fitGbdt(all, promoFlags.slice(0, all.length), hwSeason || 4);
        return forecastGbdtRecursive(m, all, steps);
      },
    ),
    evaluateCandidateModel(
      "rf_ml",
      "Random Forest Regressor (ML)",
      "ml",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 10,
      n >= 10 ? "" : "Needs at least 10 periods for bootstrap forest",
      (tr, idx) => {
        const m = fitRandomForest(tr, promoFlags.slice(0, tr.length), hwSeason || 4);
        return forecastRfRecursive(m, tr, 1, [promoFlags[idx] ?? 0])[0];
      },
      (all, steps) => {
        const m = fitRandomForest(all, promoFlags.slice(0, all.length), hwSeason || 4);
        return forecastRfRecursive(m, all, steps);
      },
    ),
    evaluateCandidateModel(
      "ridge_lag_ml",
      "Ridge Lag Autoregressive (ML)",
      "ml",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 8,
      n >= 8 ? "" : "Needs at least 8 periods for lag regression",
      (tr, idx) => {
        const m = fitRidgeLagMl(tr, promoFlags.slice(0, tr.length), hwSeason || 4);
        return forecastRidgeLagRecursive(m, tr, 1, [promoFlags[idx] ?? 0])[0];
      },
      (all, steps) => {
        const m = fitRidgeLagMl(all, promoFlags.slice(0, all.length), hwSeason || 4);
        return forecastRidgeLagRecursive(m, all, steps);
      },
    ),
    evaluateCandidateModel(
      "tsb",
      "TSB (intermittent obsolescence)",
      "intermittent",
      vals,
      holdoutStart,
      inSampleNaiveMae,
      n >= 4 && zeros > 0,
      zeros > 0 ? (n >= 4 ? "" : "Needs at least 4 periods") : "No zero-demand periods",
      (tr) => fitTsb(tr),
      (all, steps) => new Array(steps).fill(fitTsb(all)),
    ),
  ];

  // Add Inverse-WAPE Combination Ensemble of top-3 eligible base models
  const topBase = baseCandidates
    .filter((c) => c.eligible && c.wape !== null)
    .sort((a, b) => (a.wape ?? Infinity) - (b.wape ?? Infinity))
    .slice(0, 3);

  let combEval: ModelEval;
  if (topBase.length >= 2) {
    const rawW = topBase.map((m) => 1 / Math.max(0.01, m.wape ?? 1));
    const sumW = rawW.reduce((s, x) => s + x, 0);
    const weights = rawW.map((w) => w / sumW);
    const btLen = topBase[0].backtestPreds.length;
    const btPreds: number[] = [];
    let absErr = 0;
    let sqErr = 0;
    let signedErr = 0;
    let actualSum = 0;
    for (let k = 0; k < btLen; k++) {
      let pred = 0;
      for (let m = 0; m < topBase.length; m++) pred += weights[m] * (topBase[m].backtestPreds[k] ?? 0);
      btPreds.push(pred);
      const act = vals[holdoutStart + k] ?? 0;
      const diff = pred - act;
      absErr += Math.abs(diff);
      sqErr += diff * diff;
      signedErr += diff;
      actualSum += act;
    }
    const count = Math.max(1, btLen);
    const mae = absErr / count;
    const rmse = Math.sqrt(sqErr / count);
    const wape = actualSum > 0 ? absErr / actualSum : mae > 0 ? 1 : 0;
    const bias = actualSum > 0 ? signedErr / actualSum : 0;
    const mase = inSampleNaiveMae > 1e-6 ? mae / inSampleNaiveMae : 1;
    combEval = {
      model: "combination",
      label: "Inverse-WAPE ensemble (top 3)",
      family: "ensemble",
      eligible: true,
      reason: "",
      mae: Math.round(mae * 100) / 100,
      rmse: Math.round(rmse * 100) / 100,
      mase: Math.round(mase * 100) / 100,
      wape: Math.round(wape * 1000) / 1000,
      bias: Math.round(bias * 1000) / 1000,
      absErr,
      signedErr,
      backtestPreds: btPreds,
      forecastFuture: (steps: number) => {
        const mats = topBase.map((m) => m.forecastFuture(steps));
        return Array.from({ length: steps }, (_, h) => {
          let v = 0;
          for (let m = 0; m < topBase.length; m++) v += weights[m] * (mats[m][h] ?? 0);
          return Math.max(0, v);
        });
      },
    };
  } else {
    combEval = {
      model: "combination",
      label: "Inverse-WAPE ensemble (top 3)",
      family: "ensemble",
      eligible: false,
      reason: "Needs at least 2 eligible base models",
      mae: null,
      rmse: null,
      mase: null,
      wape: null,
      bias: null,
      absErr: Infinity,
      signedErr: 0,
      backtestPreds: [],
      forecastFuture: () => [],
    };
  }

  // Add Dynamic CV-Stacked Meta-Ensemble (non-negative simplex projection blending diverse ML + Statistical leaders)
  const sortedBase = baseCandidates
    .filter((c) => c.eligible && c.wape !== null)
    .sort((a, b) => (a.wape ?? Infinity) - (b.wape ?? Infinity));
  const diversePool: ModelEval[] = [];
  const seenFamilies = new Set<string>();
  for (const cand of sortedBase) {
    if (diversePool.length >= 5) break;
    if (!seenFamilies.has(cand.family) || diversePool.length < 3) {
      diversePool.push(cand);
      seenFamilies.add(cand.family);
    }
  }

  let stackEval: ModelEval;
  let stackWeightsOut: { model: string; label: string; weight: number }[] = [];
  if (diversePool.length >= 3 && diversePool[0].backtestPreds.length >= 2) {
    const btActuals = vals.slice(holdoutStart);
    const btMat = diversePool.map((m) => m.backtestPreds);
    const sWeights = fitStackedMetaWeights(btMat, btActuals);
    stackWeightsOut = diversePool
      .map((m, idx) => ({ model: m.model, label: m.label, weight: Math.round(sWeights[idx] * 1000) / 1000 }))
      .filter((x) => x.weight > 0.01)
      .sort((a, b) => b.weight - a.weight);

    const btLen = btActuals.length;
    const btPreds: number[] = [];
    let absErr = 0;
    let sqErr = 0;
    let signedErr = 0;
    let actualSum = 0;
    for (let k = 0; k < btLen; k++) {
      let pred = 0;
      for (let m = 0; m < diversePool.length; m++) pred += sWeights[m] * (btMat[m][k] ?? 0);
      btPreds.push(pred);
      const act = btActuals[k] ?? 0;
      const diff = pred - act;
      absErr += Math.abs(diff);
      sqErr += diff * diff;
      signedErr += diff;
      actualSum += act;
    }
    const count = Math.max(1, btLen);
    const mae = absErr / count;
    const rmse = Math.sqrt(sqErr / count);
    const wape = actualSum > 0 ? absErr / actualSum : mae > 0 ? 1 : 0;
    const bias = actualSum > 0 ? signedErr / actualSum : 0;
    const mase = inSampleNaiveMae > 1e-6 ? mae / inSampleNaiveMae : 1;
    stackEval = {
      model: "stack_meta",
      label: "CV-Stacked Meta-Ensemble (ML + Stat)",
      family: "ensemble",
      eligible: true,
      reason: "",
      mae: Math.round(mae * 100) / 100,
      rmse: Math.round(rmse * 100) / 100,
      mase: Math.round(mase * 100) / 100,
      wape: Math.round(wape * 1000) / 1000,
      bias: Math.round(bias * 1000) / 1000,
      absErr,
      signedErr,
      backtestPreds: btPreds,
      forecastFuture: (steps: number) => {
        const mats = diversePool.map((m) => m.forecastFuture(steps));
        return Array.from({ length: steps }, (_, h) => {
          let v = 0;
          for (let m = 0; m < diversePool.length; m++) v += sWeights[m] * (mats[m][h] ?? 0);
          return Math.max(0, v);
        });
      },
    };
  } else {
    stackEval = {
      model: "stack_meta",
      label: "CV-Stacked Meta-Ensemble (ML + Stat)",
      family: "ensemble",
      eligible: false,
      reason: "Needs at least 3 eligible models & 2+ holdout periods",
      mae: null,
      rmse: null,
      mase: null,
      wape: null,
      bias: null,
      absErr: Infinity,
      signedErr: 0,
      backtestPreds: [],
      forecastFuture: () => [],
    };
  }

  const candidates = [...baseCandidates, combEval, stackEval];
  const eligible = candidates
    .filter((c) => c.eligible)
    .sort((a, b) => (a.wape ?? Infinity) - (b.wape ?? Infinity) || (a.rmse ?? Infinity) - (b.rmse ?? Infinity));

  const winner = eligible[0] ?? candidates[0];
  const naiveEval = candidates.find((c) => c.model === "naive")!;
  const sigmaOneStep = winner.rmse !== null && winner.rmse > 0 ? winner.rmse : sd;
  const futureRaw = winner.eligible ? winner.forecastFuture(horizonSteps) : new Array(horizonSteps).fill(mean);

  // Extract real GBDT split-gain feature importance & ML vs Statistical benchmark
  let featureImportance: MlFeatureImportance[] = [];
  if (n >= 10) {
    const fullGbdt = fitGbdt(vals, promoFlags.slice(0, vals.length), hwSeason || 4);
    featureImportance = fullGbdt.featureImportances.slice(0, 8);
  }
  const bestMl = eligible.find((c) => c.family === "ml") ?? null;
  const bestStat = eligible.find((c) => c.family !== "ml" && c.family !== "ensemble") ?? null;
  const mlSummary = {
    best_ml_model: bestMl?.model ?? null,
    best_ml_label: bestMl?.label ?? null,
    best_ml_wape: bestMl?.wape ?? null,
    best_stat_model: bestStat?.model ?? null,
    best_stat_label: bestStat?.label ?? null,
    best_stat_wape: bestStat?.wape ?? null,
    ml_lift_pts:
      bestMl?.wape != null && bestStat?.wape != null
        ? Math.round((bestStat.wape - bestMl.wape) * 1000) / 10
        : null,
    stack_weights: stackWeightsOut,
  };

  return {
    candidates,
    eligible,
    winner,
    naiveEval,
    holdoutStart,
    sigmaOneStep,
    futureRaw,
    mean,
    sd,
    adi,
    featureImportance,
    mlSummary,
  };
}

export function runForecast(ds: Dataset): ForecastResult {
  return memoizeEngine("forecast", ds, "", () => runForecastUncached(ds));
}

function runForecastUncached(ds: Dataset): ForecastResult {
  const val = validateDataset(ds);
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const horizonDays = ds.settings?.horizon_days ?? 84;
  const period = ds.forecasting?.period ?? "week";
  const stepDays = period === "month" ? 30 : 7;
  const horizonPeriods = Math.max(4, Math.ceil(horizonDays / stepDays));
  const seasonLength = ds.forecasting?.season_length ?? (period === "month" ? 12 : 52);

  const periods: string[] = [];
  for (let i = 0; i < horizonPeriods; i++) {
    periods.push(addDays(start, i * stepDays));
  }

  const foundation = {
    enabled: false,
    available: false,
    model: "TimesFM",
    license: "Apache-2.0",
    detail: "19-model Statistical + Machine Learning (GBDT, Random Forest, Ridge Lag, SARIMA, Theta, STL-ETS, CV-Stacked Meta) competition with WLS-MinT family reconciliation",
  };

  if (val.blocking) {
    return {
      ok: false,
      period,
      season_length: seasonLength,
      periods,
      issues: val.issues,
      series: [],
      summary: { series: 0, wape: null, bias: null, fva: null, champions: {}, abc: {}, patterns: {}, total_final: 0, total_high: 0 },
      foundation,
      families: null,
    };
  }

  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const allEvents = ds.events ?? [];

  type HistRow = { date: string; qty: number; lost_qty: number; stockout: boolean; promo: boolean };
  const byKey = new Map<string, { location: string; product: string; rows: HistRow[] }>();
  for (const h of ds.history ?? []) {
    const k = `${h.location}|${h.product}`;
    let entry = byKey.get(k);
    if (!entry) {
      entry = { location: h.location, product: h.product, rows: [] };
      byKey.set(k, entry);
    }
    entry.rows.push({
      date: h.date,
      qty: h.qty ?? 0,
      lost_qty: h.lost_qty ?? 0,
      stockout: Boolean(h.stockout),
      promo: Boolean(h.promo),
    });
  }

  const seriesEntries = [...byKey.entries()].map(([key, entry]) => {
    entry.rows.sort((a, b) => a.date.localeCompare(b.date));
    const totalQty = entry.rows.reduce((s, r) => s + r.qty, 0);
    const price = sellingPriceOf(ds, entry.location, entry.product) ?? 100;
    const revenue = totalQty * price;
    return { key, ...entry, totalQty, revenue };
  });
  seriesEntries.sort((a, b) => b.revenue - a.revenue);
  const grandRev = Math.max(1, seriesEntries.reduce((s, x) => s + x.revenue, 0));

  let cumRev = 0;
  let wapeNum = 0;
  let naiveWapeNum = 0;
  let wapeDen = 0;
  let biasNum = 0;
  const champions: Record<string, number> = {};
  const abcCounts: Record<string, number> = {};
  const patCounts: Record<string, number> = {};

  interface IntermediateSeries {
    series: ForecastSeries;
    familyName: string;
    bucketDates: string[];
    cleanedVals: number[];
    sigmaOneStep: number;
    overrides: NonNullable<Dataset["overrides"]>;
  }

  const intermediate: IntermediateSeries[] = seriesEntries.map((entry) => {
    cumRev += entry.revenue;
    const share = cumRev / grandRev;
    const abc: "A" | "B" | "C" = share <= 0.8 ? "A" : share <= 0.95 ? "B" : "C";
    abcCounts[abc] = (abcCounts[abc] ?? 0) + 1;

    // Events touching this (location, product)
    const matchingEvents = allEvents.filter(
      (ev) =>
        (!ev.products || ev.products.length === 0 || ev.products.includes(entry.product)) &&
        (!ev.locations || ev.locations.length === 0 || ev.locations.includes(entry.location)),
    );

    const bucketMap = new Map<string, { raw: number; lost: number; stockout: boolean; promo: boolean }>();
    for (const r of entry.rows) {
      const pKey = period === "month" ? `${r.date.slice(0, 7)}-01` : r.date;
      const cur = bucketMap.get(pKey) ?? { raw: 0, lost: 0, stockout: false, promo: false };
      cur.raw += r.qty;
      cur.lost += r.lost_qty;
      cur.stockout = cur.stockout || r.stockout;
      cur.promo = cur.promo || r.promo;
      bucketMap.set(pKey, cur);
    }
    const rawEntries = [...bucketMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));

    // Tag historical buckets with overlapping demand events
    const bucketEvents = rawEntries.map(([d, agg]) => {
      const pEnd = addDays(d, stepDays - 1);
      const evs = matchingEvents.filter((ev) => ev.start <= pEnd && ev.end >= d);
      return { date: d, agg, evs };
    });

    // Identify clean non-event, non-stockout indices for neighbor baseline estimation
    const normalVals = bucketEvents
      .filter((b) => b.evs.length === 0 && !b.agg.promo && !b.agg.stockout)
      .map((b) => b.agg.raw + b.agg.lost);
    const med = medianOf(normalVals.length > 0 ? normalVals : bucketEvents.map((b) => b.agg.raw));
    const mad = medianOf((normalVals.length > 0 ? normalVals : bucketEvents.map((b) => b.agg.raw)).map((v) => Math.abs(v - med)));
    const sigmaRob = mad > 0 ? 1.4826 * mad : 0;

    // Neighbor baseline helper (median of nearest ±3 non-event, non-stockout periods)
    const neighborBaseline = (idx: number): number => {
      const neigh: number[] = [];
      for (let d = 1; d <= 4 && neigh.length < 4; d++) {
        for (const j of [idx - d, idx + d]) {
          if (j >= 0 && j < bucketEvents.length) {
            const b = bucketEvents[j];
            if (b.evs.length === 0 && !b.agg.promo && !b.agg.stockout) {
              neigh.push(b.agg.raw + b.agg.lost);
            }
          }
        }
      }
      return neigh.length > 0 ? medianOf(neigh) : med;
    };

    // Measure causal event lifts per kind & cleanse history
    const liftSamples = new Map<string, number[]>();
    const promoFlags: number[] = [];
    const histPts = bucketEvents.map((b, idx) => {
      const raw = b.agg.raw;
      const baseWithLost = raw + b.agg.lost;
      let cleaned = baseWithLost;
      let flag: "event" | "outlier" | "stockout" | null = null;
      const evNames = b.evs.map((e) => e.name || e.id);
      const isEvent = b.evs.length > 0 || b.agg.promo;
      promoFlags.push(isEvent ? 1 : 0);

      if (b.agg.stockout || b.agg.lost > 0) {
        flag = "stockout";
        const nb = neighborBaseline(idx);
        cleaned = b.agg.lost > 0 ? baseWithLost : Math.max(raw, Math.round(nb));
      } else if (isEvent) {
        flag = "event";
        const nb = neighborBaseline(idx);
        if (nb > 1e-6) {
          const observedLift = (raw - nb) / nb;
          const kinds = b.evs.length > 0 ? [...new Set(b.evs.map((e) => e.kind ?? "promo"))] : ["promo"];
          for (const k of kinds) {
            if (!liftSamples.has(k)) liftSamples.set(k, []);
            liftSamples.get(k)!.push(observedLift);
          }
        }
        cleaned = Math.max(0, Math.round(nb));
      } else if (sigmaRob > 0 && Math.abs(raw - med) > 3.5 * sigmaRob) {
        flag = "outlier";
        cleaned = Math.round(med + Math.sign(raw - med) * 2.5 * sigmaRob);
      }

      return {
        start: b.date,
        label: period === "month" ? b.date.slice(0, 7) : b.date,
        raw,
        cleaned: Math.max(0, cleaned),
        flag,
        events: evNames.length > 0 ? evNames : b.agg.promo ? ["promo"] : [],
      };
    });

    const lifts: Record<string, number> = {};
    for (const [kind, samples] of liftSamples.entries()) {
      if (samples.length > 0) {
        lifts[kind] = Math.round(medianOf(samples) * 1000) / 1000;
      }
    }

    const vals = histPts.map((p) => p.cleaned);
    const n = vals.length;
    const comp = runModelCompetition(vals, promoFlags, period, seasonLength, periods.length);
    const { candidates, eligible, winner, naiveEval, holdoutStart, sigmaOneStep, futureRaw, mean, sd, adi } = comp;
    const cv = mean > 0 ? sd / mean : 0;
    const cv2 = cv * cv;
    const pattern: "smooth" | "erratic" | "intermittent" | "lumpy" | "none" =
      n === 0 ? "none" : adi < 1.32 ? (cv2 < 0.49 ? "smooth" : "erratic") : cv2 < 0.49 ? "intermittent" : "lumpy";
    const xyz: "X" | "Y" | "Z" = cv <= 0.5 ? "X" : cv <= 1.0 ? "Y" : "Z";
    patCounts[pattern] = (patCounts[pattern] ?? 0) + 1;

    const holdoutActSum = vals.slice(holdoutStart).reduce((s, x) => s + x, 0);
    champions[winner.model] = (champions[winner.model] ?? 0) + 1;
    wapeNum += Number.isFinite(winner.absErr) ? winner.absErr : 0;
    naiveWapeNum += Number.isFinite(naiveEval.absErr) ? naiveEval.absErr : 0;
    wapeDen += holdoutActSum;
    biasNum += winner.signedErr;

    const leaderboard = [
      ...eligible.map((c, idx) => ({
        model: c.model,
        label: c.label,
        family: c.family,
        eligible: true,
        reason: "",
        mae: c.mae,
        rmse: c.rmse,
        mase: c.mase,
        wape: c.wape,
        bias: c.bias,
        rank: idx + 1,
      })),
      ...candidates
        .filter((c) => !c.eligible)
        .map((c) => ({
          model: c.model,
          label: c.label,
          family: c.family,
          eligible: false,
          reason: c.reason,
          mae: null,
          rmse: null,
          mase: null,
          wape: null,
          bias: null,
          rank: null,
        })),
    ];

    const backtest = winner.backtestPreds.map((pred, i) => {
      const idx = holdoutStart + i;
      return {
        origin: idx - 1,
        step: 1,
        start: histPts[idx]?.start ?? start,
        actual: vals[idx] ?? 0,
        forecast: Math.round(pred * 100) / 100,
      };
    });

    const overrides = (ds.overrides ?? []).filter((o) => o.location === entry.location && o.product === entry.product);
    const forecast: ForecastPoint[] = periods.map((pStart, idx) => {
      const pEnd = addDays(pStart, stepDays - 1);
      const stat = Math.max(0, Math.round(futureRaw[idx] ?? mean));

      // Apply future overlapping demand events (explicit lift OR causally measured lift)
      const futEvs = matchingEvents.filter((ev) => ev.start <= pEnd && ev.end >= pStart);
      let eventFactor = 1;
      const evLabels: string[] = [];
      for (const ev of futEvs) {
        const effLift = ev.lift != null ? ev.lift : (lifts[ev.kind ?? "promo"] ?? 0);
        eventFactor *= Math.max(0, 1 + effLift);
        evLabels.push(ev.name || ev.id);
      }
      eventFactor = Math.round(eventFactor * 1000) / 1000;
      const liftedStat = Math.max(0, Math.round(stat * eventFactor));

      const ov = overrides.find((o) => o.date >= pStart && o.date <= pEnd);
      const ovVal = ov ? (ov.qty ?? (ov.change != null ? Math.round(liftedStat * (1 + ov.change)) : null)) : null;
      const finalQty = Math.max(0, ovVal ?? liftedStat);
      const band = Math.round(1.28 * sigmaOneStep * Math.sqrt(Math.min(idx + 1, 6)));
      const lower = Math.max(0, finalQty - band);
      const upper = finalQty + band;

      return {
        start: pStart,
        end: pEnd,
        label: period === "month" ? pStart.slice(0, 7) : `W${idx + 1} (${pStart.slice(5)})`,
        share: 1,
        statistical: stat,
        event_factor: eventFactor,
        events: evLabels,
        cannibalised: 0,
        override: ovVal,
        override_reason: ov?.reason ?? "",
        override_author: ov?.author ?? "",
        final: finalQty,
        lower,
        upper,
        released_qty: finalQty,
      };
    });

    const fvaSeries =
      naiveEval.wape !== null && winner.wape !== null
        ? Math.round((naiveEval.wape - winner.wape) * 1000) / 1000
        : null;

    const prodObj = prodById.get(entry.product);
    const familyName = prodObj?.family || prodObj?.type || "General";

    const seriesObj: ForecastSeries = {
      key: entry.key,
      location: entry.location,
      product: entry.product,
      segment: {
        abc,
        xyz,
        pattern,
        lifecycle: n >= 8 ? "mature" : "new",
        revenue: Math.round(entry.revenue),
        revenue_share: Math.round((entry.revenue / grandRev) * 10000) / 10000,
        adi: Math.round(adi * 100) / 100,
        cv2: Math.round(cv2 * 100) / 100,
        error_cv: mean > 0 ? Math.round((sigmaOneStep / mean) * 100) / 100 : Math.round(cv * 100) / 100,
        suggested_service_level: abc === "A" ? 0.98 : abc === "B" ? 0.95 : 0.9,
      },
      history: histPts,
      leaderboard,
      champion: winner.model,
      champion_label: winner.label,
      fva: fvaSeries,
      backtest,
      forecast,
      lifts,
      sigma_one_step: Math.round(sigmaOneStep * 100) / 100,
      demand_cv_weekly: Math.round(cv * 100) / 100,
      notes: [],
      feature_importance: comp.featureImportance,
      ml_summary: comp.mlSummary,
    };

    return {
      series: seriesObj,
      familyName,
      bucketDates: histPts.map((h) => h.start),
      cleanedVals: vals,
      sigmaOneStep,
      overrides,
    };
  });

  // ---- WLS-MinT Optimal Hierarchical Reconciliation + Family Top-Down Overrides ----
  const byFamily = new Map<string, IntermediateSeries[]>();
  for (const item of intermediate) {
    if (!byFamily.has(item.familyName)) byFamily.set(item.familyName, []);
    byFamily.get(item.familyName)!.push(item);
  }

  const famOverrides = ds.family_overrides ?? [];
  const familiesOut: FamilyPlan[] = [];

  for (const [familyName, members] of [...byFamily.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    // 1. Direct aggregate family forecast on summed cleaned history -> WLS-MinT optimal reconciliation
    if (members.length >= 2) {
      const famHistMap = new Map<string, number>();
      for (const m of members) {
        for (let i = 0; i < m.bucketDates.length; i++) {
          const d = m.bucketDates[i];
          famHistMap.set(d, (famHistMap.get(d) ?? 0) + (m.cleanedVals[i] ?? 0));
        }
      }
      const famHistVals = [...famHistMap.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([, q]) => q);

      if (famHistVals.length >= 4) {
        const famComp = runModelCompetition(
          famHistVals,
          new Array(famHistVals.length).fill(0),
          period,
          seasonLength,
          periods.length,
        );
        const wF = Math.max(1e-3, famComp.sigmaOneStep * famComp.sigmaOneStep);
        const childW = members.map((m) => Math.max(1e-3, m.sigmaOneStep * m.sigmaOneStep));
        const sumChildW = childW.reduce((s, w) => s + w, 0);

        for (let t = 0; t < periods.length; t++) {
          const yHatFam = Math.max(0, famComp.futureRaw[t] ?? 0);
          const sumChildStat = members.reduce((s, m) => s + m.series.forecast[t].statistical, 0);
          const diff = yHatFam - sumChildStat;
          // Exact WLS-MinT projection: y_tilde_i = y_hat_i + (w_i / (w_F + sum w_k)) * (y_hat_F - sum y_hat_k)
          const denom = wF + sumChildW;
          if (denom > 0 && Math.abs(diff) > 1e-6) {
            const rawReconciled = members.map((m, idx) =>
              Math.max(0, m.series.forecast[t].statistical + (childW[idx] / denom) * diff),
            );
            const targetCoherentSum = sumChildStat + (sumChildW / denom) * diff;
            const rawSum = rawReconciled.reduce((s, x) => s + x, 0);
            const scale = rawSum > 1e-6 ? Math.max(0, targetCoherentSum) / rawSum : 1;

            for (let idx = 0; idx < members.length; idx++) {
              const pt = members[idx].series.forecast[t];
              const reconciledStat = Math.max(0, Math.round(rawReconciled[idx] * scale));
              pt.statistical = reconciledStat;
              if (pt.override === null) {
                const lifted = Math.max(0, Math.round(reconciledStat * pt.event_factor));
                const band = Math.round(1.28 * members[idx].sigmaOneStep * Math.sqrt(Math.min(t + 1, 6)));
                pt.final = lifted;
                pt.released_qty = lifted;
                pt.lower = Math.max(0, lifted - band);
                pt.upper = lifted + band;
              }
            }
          }
        }
      }
    }

    // 2. Apply top-down family overrides (preserving locked series overrides!)
    const famPeriods: FamilyPlan["periods"] = periods.map((pStart, t) => {
      const pEnd = addDays(pStart, stepDays - 1);
      const statSum = members.reduce((s, m) => s + Math.round(m.series.forecast[t].statistical * m.series.forecast[t].event_factor), 0);
      const fov = famOverrides.find(
        (o) => o.family === familyName && !o.location && o.date >= pStart && o.date <= pEnd,
      );
      const fovTarget =
        fov != null
          ? fov.qty != null
            ? Math.max(0, fov.qty)
            : fov.change != null
              ? Math.max(0, Math.round(statSum * (1 + fov.change)))
              : null
          : null;

      if (fovTarget !== null) {
        const locked = members.filter((m) => m.series.forecast[t].override !== null);
        const unlocked = members.filter((m) => m.series.forecast[t].override === null);
        const lockedSum = locked.reduce((s, m) => s + m.series.forecast[t].final, 0);
        const remainingBudget = Math.max(0, fovTarget - lockedSum);

        if (unlocked.length > 0) {
          const unlockedBaseSum = unlocked.reduce((s, m) => s + Math.max(0, m.series.forecast[t].final), 0);
          let allocated = 0;
          unlocked.forEach((m, idx) => {
            const pt = m.series.forecast[t];
            const shareRatio = unlockedBaseSum > 0 ? pt.final / unlockedBaseSum : 1 / unlocked.length;
            const valQty =
              idx === unlocked.length - 1
                ? Math.max(0, Math.round(remainingBudget - allocated))
                : Math.max(0, Math.round(remainingBudget * shareRatio));
            allocated += valQty;
            const band = Math.round(1.28 * m.sigmaOneStep * Math.sqrt(Math.min(t + 1, 6)));
            pt.final = valQty;
            pt.released_qty = valQty;
            pt.lower = Math.max(0, valQty - band);
            pt.upper = valQty + band;
            if (!pt.override_reason) pt.override_reason = `Reconciled from ${familyName} override`;
          });
        }
      }

      const finalSum = members.reduce((s, m) => s + m.series.forecast[t].final, 0);
      const anyOverridden = fovTarget !== null || members.some((m) => m.series.forecast[t].override !== null);
      return {
        start: pStart,
        end: pEnd,
        label: period === "month" ? pStart.slice(0, 7) : `W${t + 1} (${pStart.slice(5)})`,
        statistical: Math.round(statSum),
        final: Math.round(finalSum),
        overridden: anyOverridden,
        override: fovTarget !== null ? Math.round(fovTarget) : null,
      };
    });

    familiesOut.push({
      family: familyName,
      series: members.length,
      periods: famPeriods,
    });
  }

  const series = intermediate.map((x) => x.series);
  let totalFinal = 0;
  let totalHigh = 0;
  for (const s of series) {
    for (const pt of s.forecast) {
      totalFinal += pt.final;
      totalHigh += pt.upper;
    }
  }

  const summaryWape = wapeDen > 0 ? Math.round((wapeNum / wapeDen) * 1000) / 1000 : null;
  const summaryNaiveWape = wapeDen > 0 ? naiveWapeNum / wapeDen : null;
  const summaryFva =
    summaryNaiveWape !== null && summaryWape !== null
      ? Math.round((summaryNaiveWape - summaryWape) * 1000) / 1000
      : null;

  return {
    ok: true,
    period,
    season_length: seasonLength,
    periods,
    issues: val.issues,
    series,
    summary: {
      series: series.length,
      wape: summaryWape,
      bias: wapeDen > 0 ? Math.round((biasNum / wapeDen) * 1000) / 1000 : null,
      fva: summaryFva,
      champions,
      abc: abcCounts,
      patterns: patCounts,
      total_final: Math.round(totalFinal),
      total_high: Math.round(totalHigh),
    },
    foundation,
    families: familiesOut.length > 0 ? familiesOut : null,
  };
}

export function releaseForecast(ds: Dataset) {
  const fc = runForecast(ds);
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));
  const kept = (next.demand ?? []).filter((d) => d.kind !== "forecast");
  const added: NonNullable<Dataset["demand"]> = [];
  const madeToOrder: { location: string; product: string }[] = [];
  const cvSuggestions: { location: string; product: string; current: number | null; suggested: number }[] = [];

  let idx = 1;
  for (const s of fc.series) {
    const lp = lpByKey.get(`${s.location}|${s.product}`);
    if (lp?.strategy === "MTO") {
      madeToOrder.push({ location: s.location, product: s.product });
      continue;
    }
    if (s.demand_cv_weekly != null && s.demand_cv_weekly > 0) {
      cvSuggestions.push({
        location: s.location,
        product: s.product,
        current: lp?.safety_stock?.demand_cv ?? null,
        suggested: s.demand_cv_weekly,
      });
    }
    for (const pt of s.forecast) {
      if (pt.final <= 0) continue;
      added.push({
        id: `FC-${String(idx++).padStart(4, "0")}`,
        kind: "forecast",
        location: s.location,
        product: s.product,
        date: pt.start,
        qty: pt.final,
        priority: 5,
        complete_delivery: false,
        customer_ref: "",
        discount: 0,
        released: true,
      });
    }
  }

  const removed = (next.demand ?? []).length - kept.length;
  next.demand = [...kept, ...added];
  return {
    dataset: next,
    patch: null,
    release: {
      replaced: removed,
      records: added.length,
      written: added.length,
      series: fc.series.length - madeToOrder.length,
      total_qty: added.reduce((s, r) => s + r.qty, 0),
      from_date: fc.periods[0] ?? null,
      to_date: fc.periods[fc.periods.length - 1] ?? null,
      dropped: [],
      made_to_order: madeToOrder,
      cv_suggestions: cvSuggestions,
      notes: [],
    },
  };
}

export function runValueAdd(ds: Dataset): ValueAdd {
  const recs = ds.accuracy ?? [];
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const sorted = [...recs].sort((a, b) => a.start.localeCompare(b.start));

  const prevActualBySeries = new Map<string, number>();
  const enriched = sorted.map((r) => {
    const sk = `${r.location}|${r.product}`;
    const naive = prevActualBySeries.get(sk) ?? r.actual;
    prevActualBySeries.set(sk, r.actual);
    return { ...r, naive };
  });

  const buildGroup = (key: string, label: string, rows: typeof enriched) => {
    const actual = rows.reduce((s, r) => s + r.actual, 0);
    const fcSum = rows.reduce((s, r) => s + r.forecast, 0);
    const naiveSum = rows.reduce((s, r) => s + r.naive, 0);
    const absFc = rows.reduce((s, r) => s + Math.abs(r.forecast - r.actual), 0);
    const absNaive = rows.reduce((s, r) => s + Math.abs(r.naive - r.actual), 0);
    const wapeNaive = actual > 0 ? Math.round((absNaive / actual) * 1000) / 1000 : null;
    const wapeFc = actual > 0 ? Math.round((absFc / actual) * 1000) / 1000 : null;
    const biasNaive = actual > 0 ? Math.round(((naiveSum - actual) / actual) * 1000) / 1000 : null;
    const biasFc = actual > 0 ? Math.round(((fcSum - actual) / actual) * 1000) / 1000 : null;
    const statVa = wapeNaive !== null && wapeFc !== null ? Math.round((wapeNaive - wapeFc) * 1000) / 1000 : null;
    return {
      key,
      label,
      periods: rows.length,
      actual: Math.round(actual),
      layers: [
        { layer: "naive" as const, label: "Naive (lag-1)", forecast: Math.round(naiveSum), wape: wapeNaive, bias: biasNaive, value_add: 0 },
        { layer: "statistical" as const, label: "Statistical", forecast: Math.round(fcSum), wape: wapeFc, bias: biasFc, value_add: statVa },
        { layer: "adjusted" as const, label: "Events & NPI", forecast: Math.round(fcSum), wape: wapeFc, bias: biasFc, value_add: 0 },
        { layer: "final" as const, label: "Consensus (final)", forecast: Math.round(fcSum), wape: wapeFc, bias: biasFc, value_add: 0 },
      ],
      overrides: 0,
      improved: 0,
    };
  };

  const byFamily = new Map<string, typeof enriched>();
  for (const r of enriched) {
    const fam = prodById.get(r.product)?.family || prodById.get(r.product)?.type || "Other";
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam)!.push(r);
  }
  const families = [...byFamily.entries()].map(([fam, rows]) => buildGroup(fam, fam, rows));

  const byPeriod = new Map<string, typeof enriched>();
  for (const r of enriched) {
    if (!byPeriod.has(r.start)) byPeriod.set(r.start, []);
    byPeriod.get(r.start)!.push(r);
  }
  const periods = [...byPeriod.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([pStart, rows]) => {
      const actual = rows.reduce((s, r) => s + r.actual, 0);
      const absErr = rows.reduce((s, r) => s + Math.abs(r.forecast - r.actual), 0);
      const wape = actual > 0 ? Math.round((absErr / actual) * 1000) / 1000 : null;
      return {
        start: pStart,
        label: pStart,
        actual: Math.round(actual),
        statistical_wape: wape,
        final_wape: wape,
      };
    });

  const trackingLimit = 4;
  const bySeries = new Map<string, typeof enriched>();
  for (const r of enriched) {
    const sk = `${r.location}|${r.product}`;
    if (!bySeries.has(sk)) bySeries.set(sk, []);
    bySeries.get(sk)!.push(r);
  }
  const tracking: ValueAdd["tracking"] = [];
  let biasedCount = 0;
  for (const [, rows] of bySeries.entries()) {
    const cumErr = rows.reduce((s, r) => s + (r.forecast - r.actual), 0);
    const mad = rows.reduce((s, r) => s + Math.abs(r.forecast - r.actual), 0) / Math.max(1, rows.length);
    const signal = mad > 1e-6 ? Math.round((cumErr / mad) * 100) / 100 : 0;
    const tripped = Math.abs(signal) > trackingLimit;
    if (tripped) biasedCount += 1;
    const fcSum = Math.round(rows.reduce((s, r) => s + r.forecast, 0));
    const actSum = Math.round(rows.reduce((s, r) => s + r.actual, 0));
    tracking.push({
      location: rows[0].location,
      product: rows[0].product,
      periods: rows.length,
      forecast: fcSum,
      actual: actSum,
      rsfe: Math.round(cumErr * 100) / 100,
      mad: Math.round(mad * 100) / 100,
      signal,
      biased: tripped,
      direction: cumErr > 0 ? "over" : cumErr < 0 ? "under" : "",
    });
  }
  tracking.sort((a, b) => Math.abs(b.signal) - Math.abs(a.signal));

  return {
    period: ds.forecasting?.period ?? "week",
    lag: ds.forecasting?.fva_lag ?? 1,
    measured_to: sorted.length > 0 ? sorted[sorted.length - 1].end : (ds.settings?.planning_start ?? null),
    measured: recs.length,
    waiting: 0,
    total: buildGroup("all", "All series", enriched),
    families,
    planners: [],
    periods,
    costly: [],
    tracking,
    tracking_limit: trackingLimit,
    biased: biasedCount,
    notes: [],
  };
}
