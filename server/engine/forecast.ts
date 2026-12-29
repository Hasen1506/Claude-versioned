/**
 * Demand Planning Engine:
 *  - History on calendar periods (periods.ts), then event, promotion, stock-out & outlier cleansing
 *  - Causal event lift estimation (measured from past events, applied to future events)
 *  - 19-model rolling-origin competition, scored several periods ahead as the forecast is used
 *    (baselines, smoothing, regression, intermittent, ML and two ensembles)
 *  - WLS-MinT (Variance-Scaled Minimum Trace) Optimal Hierarchical Reconciliation
 *    across Product Families + Top-Down Locked-Override Disaggregation
 *  - Forecast Value Added (FVA) & Tracking Signals
 */
import { measured } from "./accuracy.ts";
import { suggestedService } from "./inventoryPolicy.ts";
import { sellingPriceOf, validateDataset } from "./core.ts";
import { memoizeEngine } from "./cache.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { nodeKey } from "./plan/model.ts";
import { buildHistory, dayNum, grid, isoOf, spread, type Cadence, type Grid, type SeriesHistory } from "./periods.ts";
import { tupleKey } from "./reversals.ts";
import { isDay } from "./say.ts";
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
type Pattern = ForecastSeries["segment"]["pattern"];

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
  const firstLen = Math.min(s, train.length);
  const firstSeasonMean = firstLen > 0 ? train.slice(0, firstLen).reduce((a, b) => a + b, 0) / firstLen : 0;
  const secondLen = Math.min(s, Math.max(0, train.length - s));
  let level = firstSeasonMean;
  let trend = 0;
  if (secondLen === s) {
    const secondSeasonMean = train.slice(s, 2 * s).reduce((a, b) => a + b, 0) / s;
    trend = (secondSeasonMean - firstSeasonMean) / s;
  } else if (secondLen > 0) {
    // Matched-pair slope avoids biasing partial 2nd season against full 1st season mean (ED-5).
    let diff = 0;
    for (let i = 0; i < secondLen; i++) diff += train[s + i] - train[i];
    trend = diff / (secondLen * s);
  }
  const seasonals = new Array(s).fill(0);
  for (let i = 0; i < firstLen; i++) {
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

// ---- intermittent demand: Croston, SBA (bias removed) and TSB (a dying item decays) ----
const ALPHA_I = 0.1;

function fitCroston(train: number[], sba: boolean): number {
  const hits = train.flatMap((x, i) => (x > 0 ? [i] : []));
  if (!hits.length) return 0;
  let size = train[hits[0]];
  let interval = hits.length > 1 ? (hits[hits.length - 1] - hits[0]) / (hits.length - 1) : train.length;
  let q = 1;
  for (const x of train.slice(hits[0] + 1)) {
    if (x > 0) {
      size += ALPHA_I * (x - size);
      interval += ALPHA_I * (q - interval);
      q = 1;
    } else q += 1;
  }
  return ((sba ? 1 - ALPHA_I / 2 : 1) * size) / interval;
}

/** Teunter-Syntetos-Babai: smooths the chance of a sale every period. */
function fitTsb(train: number[]): number {
  const nz = train.filter((x) => x > 0);
  if (!nz.length) return 0;
  let prob = nz.length / train.length;
  let size = nz.reduce((a, b) => a + b, 0) / nz.length;
  for (const x of train) {
    prob += ALPHA_I * ((x > 0 ? 1 : 0) - prob);
    if (x > 0) size += ALPHA_I * (x - size);
  }
  return prob * size;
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

// ---- competition -------------------------------------------------------------------------------

interface Model {
  id: ForecastModelId;
  label: string;
  family: string;
  /** Periods of history the model needs before it can forecast. */
  min: number;
  only?: "smooth" | "intermittent";
  fit: (train: number[], steps: number, promo: number[]) => number[];
}

const flat = (v: number, steps: number) => new Array<number>(steps).fill(v);
const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const sd = (a: number[]) => {
  if (!a.length) return 0;
  const m = mean(a);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - m) ** 2;
  return Math.sqrt(s / a.length);
};

/** The candidates, simplest first (an exact tie goes to the simpler one). `season` is periods per year
 *  (or the company's setting); seasonal models need one full season and two periods more. */
function baseModels(season: number): Model[] {
  const s = season;
  const seasonal = s + 2;
  // models that only use a season where the history shows one
  const cycle = (train: number[]) => (train.length >= seasonal ? s : 4);
  const ml = <T>(fit: (v: number[], p: number[], s: number) => T, run: (m: T, v: number[], h: number) => number[]) =>
    (train: number[], h: number, promo: number[]) => run(fit(train, promo, cycle(train)), train, h);
  return [
    { id: "naive", label: "Naive (last period)", family: "baseline", min: 1, fit: (t, h) => flat(t[t.length - 1], h) },
    { id: "moving_average", label: "Moving average (4-period)", family: "smoothing", min: 4, fit: (t, h) => flat(mean(t.slice(-4)), h) },
    {
      id: "seasonal_naive", label: `Seasonal naive (lag ${s})`, family: "baseline", min: s, only: "smooth",
      fit: (t, h) => Array.from({ length: h }, (_, i) => t[t.length - s + (i % s)]),
    },
    { id: "ses", label: "Simple exponential smoothing", family: "smoothing", min: 3, fit: (t, h) => flat(fitSesAlpha(t).level, h) },
    { id: "croston", label: "Croston (intermittent)", family: "intermittent", min: 4, only: "intermittent", fit: (t, h) => flat(fitCroston(t, false), h) },
    { id: "sba", label: "Croston-SBA (unbiased intermittent)", family: "intermittent", min: 4, only: "intermittent", fit: (t, h) => flat(fitCroston(t, true), h) },
    { id: "tsb", label: "TSB (intermittent obsolescence)", family: "intermittent", min: 4, only: "intermittent", fit: (t, h) => flat(fitTsb(t), h) },
    { id: "holt_damped", label: "Holt damped trend", family: "trend", min: 5, only: "smooth", fit: (t, h) => forecastHoltDamped(fitHoltDamped(t), h) },
    { id: "theta", label: "Theta method (M3/M4)", family: "statistical", min: 5, only: "smooth", fit: (t, h) => forecastTheta(fitTheta(t), h) },
    {
      id: "regression", label: "Causal trend + harmonic regression", family: "causal", min: 6, only: "smooth",
      fit: (t, h) => {
        const fn = fitCausalHarmonicRegression(t, [], t.length >= seasonal ? s : 0);
        return Array.from({ length: h }, (_, i) => fn(t.length + i, 0));
      },
    },
    {
      id: "holt_winters", label: `Holt-Winters additive (s=${s})`, family: "seasonal", min: Math.max(seasonal, 8), only: "smooth",
      fit: (t, h) => forecastHoltWintersAdditive(fitHoltWintersAdditive(t, s), t.length, h),
    },
    {
      id: "hw_mult", label: `Holt-Winters multiplicative (s=${s})`, family: "seasonal", min: Math.max(seasonal, 8), only: "smooth",
      fit: (t, h) => forecastHoltWintersMultiplicative(fitHoltWintersMultiplicative(t, s), t.length, h),
    },
    {
      id: "stl_ets", label: `STL decomposition + ETS (s=${s})`, family: "seasonal", min: Math.max(seasonal, 8), only: "smooth",
      fit: (t, h) => forecastStlEts(fitStlEts(t, s), t.length, h),
    },
    { id: "sarima", label: "Seasonal AR / SARIMA", family: "statistical", min: 8, only: "smooth", fit: (t, h) => forecastSarima(fitSarima(t, cycle(t)), t, h) },
    { id: "ridge_lag_ml", label: "Ridge Lag Autoregressive (ML)", family: "ml", min: 8, only: "smooth", fit: ml(fitRidgeLagMl, forecastRidgeLagRecursive) },
    { id: "gbdt_ml", label: "Gradient Boosted Trees (GBDT ML)", family: "ml", min: 10, only: "smooth", fit: ml(fitGbdt, forecastGbdtRecursive) },
    { id: "rf_ml", label: "Random Forest Regressor (ML)", family: "ml", min: 10, only: "smooth", fit: ml(fitRandomForest, forecastRfRecursive) },
  ];
}

const COMPARED_ONLY: ForecastModelId[] = ["gbdt_ml", "rf_ml"];
const COMBINED: ForecastModelId[] = ["ses", "holt_damped", "holt_winters"];
const STACKED: ForecastModelId[] = ["moving_average", "seasonal_naive", "ses", "holt_damped", "theta", "holt_winters", "ridge_lag_ml", "gbdt_ml"];

interface Score {
  model: ForecastModelId;
  label: string;
  family: string;
  complexity: number;
  eligible: boolean;
  reason: string;
  mae: number | null;
  rmse: number | null;
  mase: number | null;
  wape: number | null;
  bias: number | null;
  preds: number[][]; // one forecast per backtest origin
}

interface Competition {
  scores: Score[]; // eligible best first, then the others
  champion: Score | null;
  forecast: number[];
  sigma: number[];
  sigmaOneStep: number | null;
  origins: number[];
  stackWeights: { model: string; label: string; weight: number }[];
  nonFinite: ForecastModelId[];
  forecastNonFinite: boolean;
}

/** Training lengths of the backtest origins (spread over the last season) and the steps each one forecasts. */
function originsFor(n: number, season: number, k: number, horizon: number): { origins: number[]; h: number } {
  const h = Math.min(horizon, Math.max(1, Math.floor(n / 3)));
  const last = n - h;
  if (last < 2) return { origins: [], h: 0 };
  // the earliest origin leaves enough history for the seasonal (or else the ML) models where it can
  const lo = Math.min(last, last >= season + 2 ? season + 2 : 10);
  const stride = Math.max(1, Math.floor(Math.min(season, last - lo + 1) / k));
  const out = Array.from({ length: k }, (_, i) => last - i * stride).filter((o) => o >= lo);
  return { origins: out.reverse(), h };
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

function compete(
  rawY: number[],
  promo: number[],
  steps: number,
  season: number,
  pattern: Pattern,
  settings: { origins: number; horizon: number; minHistory: number; metric: string },
  cleanFull: number[] = rawY,
  cleanTrain: (len: number) => number[] = (len) => rawY.slice(0, len),
): Competition {
  const n = rawY.length;
  const models = baseModels(season);
  const sporadic = pattern === "intermittent" || pattern === "lumpy";
  const { origins, h } = n >= settings.minHistory ? originsFor(n, season, settings.origins, settings.horizon) : { origins: [], h: 0 };
  // Score strictly against raw/unclipped holdout actuals; compute MASE scale from training slice before the final origin (ED-6).
  const actual = origins.map((o) => rawY.slice(o, o + h));
  const scaleEnd = origins.length ? origins[origins.length - 1] : n;
  const scaleSlice = rawY.slice(0, Math.max(2, scaleEnd));
  const diffs = scaleSlice.slice(1).map((v, i) => Math.abs(v - scaleSlice[i]));
  const scale = mean(diffs) || mean(scaleSlice) || 1;
  const trainCache = new Map<number, number[]>();
  const getTrain = (len: number) => {
    let t = trainCache.get(len);
    if (!t) {
      t = cleanTrain(len);
      trainCache.set(len, t);
    }
    return t;
  };

  const scored = (m: { id: ForecastModelId; label: string; family: string }, complexity: number, preds: number[][], reason: string): Score => {
    const base = { model: m.id, label: m.label, family: m.family, complexity, preds };
    if (reason) return { ...base, eligible: false, reason, mae: null, rmse: null, mase: null, wape: null, bias: null };
    const a = actual.flat();
    const err = preds.flat().map((p, i) => p - a[i]);
    const total = a.reduce((s, x) => s + x, 0);
    const abs = err.reduce((s, x) => s + Math.abs(x), 0);
    const mae = abs / err.length;
    return {
      ...base, eligible: true, reason: "",
      mae: r2(mae),
      rmse: r2(Math.sqrt(mean(err.map((e) => e * e)))),
      mase: r2(mae / scale),
      // Undefined when holdout actuals sum to 0 and errors are positive (do not cap WAPE at 1 or report bias 0; ED-34).
      wape: total > 0 ? r3(abs / total) : mae > 0 ? null : 0,
      bias: total > 0 ? r3(err.reduce((s, x) => s + x, 0) / total) : mae > 0 ? null : 0,
    };
  };

  const nonFinite = new Set<ForecastModelId>();
  const clipChecked = (f: number[]) => {
    let bad = false;
    const vals = f.map((v) => {
      if (!Number.isFinite(v)) {
        bad = true;
        return 0;
      }
      return Math.max(0, v);
    });
    return { vals, bad };
  };
  const run = (m: Model, train: number[], k: number) => clipChecked(m.fit(train, k, promo.slice(0, train.length)));

  const scores = models.map((m, i) => {
    let reason = "";
    if (m.only === "smooth" && sporadic) reason = "Intermittent series";
    else if (m.only === "intermittent" && !sporadic) reason = "For intermittent series only";
    else if (!origins.length) reason = `Needs at least ${settings.minHistory} periods`;
    else if (origins[0] < m.min) reason = `Needs at least ${m.min + h} periods`;
    if (reason) return scored(m, i, [], reason);
    const preds: number[][] = [];
    let sawBad = false;
    for (const o of origins) {
      const res = run(m, getTrain(o), h);
      if (res.bad) sawBad = true;
      preds.push(res.vals);
    }
    if (sawBad) {
      nonFinite.add(m.id);
      return scored(m, i, [], "Produced non-finite forecast");
    }
    return scored(m, i, preds, "");
  });
  const byId = new Map(scores.map((s) => [s.model, s]));

  const blend = (members: Score[], weights: number[], o: number): number[] =>
    Array.from({ length: h }, (_, t) => members.reduce((s, m, i) => s + weights[i] * m.preds[o][t], 0));
  const combMembers = COMBINED.map((id) => byId.get(id)!).filter((s) => s.eligible);
  const comb = { id: "combination" as const, label: "Average of the smoothing models", family: "ensemble" };
  scores.push(
    combMembers.length >= 2
      ? scored(comb, 100, origins.map((_, o) => blend(combMembers, flat(1 / combMembers.length, combMembers.length), o)), "")
      : scored(comb, 100, [], "Needs two of SES, damped trend and Holt-Winters"),
  );

  // Stacked weights purge any origin whose forecast horizon [o_j, o_j + h) overlaps [startO, endO) (ED-7).
  const stackMembers = STACKED.map((id) => byId.get(id)!).filter((s) => s.eligible);
  const stack = { id: "stack_meta" as const, label: "CV-Stacked Meta-Ensemble (ML + Stat)", family: "ensemble" };
  const weightsForRange = (startO: number, endO: number) => {
    const keptIdx = origins.flatMap((oj, j) => (oj + h <= startO || oj >= endO ? [j] : []));
    if (!keptIdx.length) return flat(1 / stackMembers.length, stackMembers.length);
    return fitStackedMetaWeights(
      stackMembers.map((m) => keptIdx.flatMap((j) => m.preds[j])),
      keptIdx.flatMap((j) => actual[j]),
    );
  };
  const hasDisjointPair = origins.some((oi, i) => origins.some((oj, j) => i !== j && Math.abs(oj - oi) >= h));
  const canStack = stackMembers.length >= 3 && origins.length >= 2 && hasDisjointPair;
  scores.push(
    canStack
      ? scored(stack, 101, origins.map((o, k) => blend(stackMembers, weightsForRange(o, o + h), k)), "")
      : scored(stack, 101, [], "Needs 3 eligible models and non-overlapping backtest origins"),
  );
  const finalWeights = canStack ? weightsForRange(Infinity, Infinity) : [];

  // On mostly-empty series the absolute error rewards forecasting nothing: rank those by squared error.
  const metric = (s: Score) => (sporadic || settings.metric === "rmse" || s.wape === null ? s.rmse! : settings.metric === "mase" ? s.mase! : s.wape);
  const eligible = scores.filter((s) => s.eligible).sort((a, b) => metric(a) - metric(b) || a.complexity - b.complexity);
  // Two guards against a lucky backtest. Trees cannot go beyond levels they have seen, so they are only
  // compared. And on regular series a model must miss a tenth less than repeating the last period to replace it.
  const naive = eligible.find((s) => s.model === "naive");
  let champion = eligible.find((s) => !COMPARED_ONLY.includes(s.model)) ?? null;
  if (!sporadic && naive && champion && metric(champion) > 0.9 * metric(naive)) champion = naive;

  /** The models behind a score: one, or the members of an average. */
  const membersOf = (s: Score): Model[] =>
    (s.model === "combination" ? combMembers : s.model === "stack_meta" ? stackMembers : [s]).map((m) => models.find((x) => x.id === m.model)!);
  let forecastNonFinite = false;
  const predict = (s: Score, train: number[], k: number, weightsOverride?: number[], recordBad = false): number[] => {
    const ms = membersOf(s);
    const fc = ms.map((m) => {
      const res = run(m, train, k);
      if (res.bad && recordBad) {
        forecastNonFinite = true;
        nonFinite.add(m.id);
      }
      return res.vals;
    });
    const weights = weightsOverride ?? (s.model === "stack_meta" ? finalWeights : flat(1 / fc.length, fc.length));
    return Array.from({ length: k }, (_, t) => fc.reduce((a, f, i) => a + weights[i] * f[t], 0));
  };
  const forecast = champion ? predict(champion, cleanFull, steps, undefined, true) : flat(mean(cleanFull), steps);

  let sigma = flat(n > 1 ? sd(cleanFull) : mean(cleanFull) * 0.5, steps);
  let sigmaOneStep: number | null = null;
  if (champion) {
    // How far the forecast misses an ordinary period, from every period of the last season (a handful of errors says little
    // about how large the next one is). Known from today, past and target alike are the cleaned demand: a promotion, a
    // stock-out or a one-off the forecast isn't meant to hit says nothing about the usual spread. The weights of an average
    // come from origins that don't overlap the periods it is measured on (ED-7).
    const miss: number[][] = Array.from({ length: h }, () => []);
    const least = Math.min(origins[0], Math.max(settings.minHistory, 2, ...membersOf(champion).map((m) => m.min)));
    for (let o = Math.max(least, n - Math.max(season, 12, h)); o < n; o++) {
      const f = predict(champion, cleanFull.slice(0, o), Math.min(h, n - o), champion.model === "stack_meta" ? weightsForRange(o, Math.min(n, o + h)) : undefined);
      for (let t = 0; t < h && o + t < n; t++) miss[t].push((f[t] - cleanFull[o + t]) ** 2);
    }
    const byStep = miss.map((m) => Math.sqrt(mean(m)));
    sigmaOneStep = byStep[0];
    sigma = Array.from({ length: steps }, (_, t) => (t < h ? byStep[t] : byStep[h - 1] * Math.sqrt((t + 1) / h)));
  }

  return {
    // the model in use first, then the rest by their error
    scores: [...eligible.filter((s) => s === champion), ...eligible.filter((s) => s !== champion), ...scores.filter((s) => !s.eligible)],
    champion,
    forecast,
    sigma,
    sigmaOneStep,
    origins,
    stackWeights: stackMembers
      .map((m, i) => ({ model: m.model, label: m.label, weight: r3(finalWeights[i] ?? 0) }))
      .filter((x) => x.weight > 0.01)
      .sort((a, b) => b.weight - a.weight),
    nonFinite: [...nonFinite],
    forecastNonFinite,
  };
}

// ---- cleansing -----------------------------------------------------------------------------------

/** Syntetos, Boylan & Croston (2005) demand patterns. */
function classify(y: number[]) {
  const nz = y.filter((v) => v > 0);
  if (!nz.length) return { pattern: "none" as Pattern, adi: 0, cv2: 0 };
  const adi = y.length / nz.length;
  const cv2 = nz.length > 1 ? (sd(nz) / mean(nz)) ** 2 : 0;
  const pattern: Pattern = adi < 1.32 ? (cv2 < 0.49 ? "smooth" : "erratic") : cv2 < 0.49 ? "intermittent" : "lumpy";
  return { pattern, adi, cv2 };
}

/** Calendar-known event/promo/stockout flags for a series (safe to compute once before rolling-origin slicing). */
function cleanseMeta(ds: Dataset, h: SeriesHistory) {
  const n = h.raw.length;
  const events = (ds.events ?? []).filter(
    (ev) => (!ev.products?.length || ev.products.includes(h.product)) && (!ev.locations?.length || ev.locations.includes(h.location)),
  );
  const names: string[][] = [];
  const kinds: string[][] = [];
  const baseFlags: ForecastSeries["history"][number]["flag"][] = [];
  for (let i = 0; i < n; i++) {
    const from = isoOf(h.grid.start(h.first + i));
    const to = isoOf(h.grid.end(h.first + i) - 1);
    const evs = events.filter((ev) => ev.start <= to && ev.end >= from);
    names.push(evs.length ? evs.map((e) => e.name || e.id) : h.promo[i] ? ["promo"] : []);
    kinds.push(evs.length ? [...new Set(evs.map((e) => e.kind ?? "promo"))] : h.promo[i] ? ["promo"] : []);
    baseFlags.push(h.stockout[i] || h.lost[i] > 0 ? "stockout" : names[i].length ? "event" : null);
  }
  return { events, names, kinds, baseFlags };
}

/** Demand, not sales, computed strictly on indices [0, endLen) so rolling backtests never leak holdout rows (ED-6). */
function cleanseRange(
  raw: number[],
  lost: number[],
  names: string[][],
  kinds: string[][],
  baseFlags: ForecastSeries["history"][number]["flag"][],
  endLen: number,
  season: number,
  method: string,
  limit: number,
  withLifts: boolean,
) {
  const n = endLen;
  const flags = baseFlags.slice(0, n);
  const demand = new Array<number>(n);
  for (let i = 0; i < n; i++) demand[i] = raw[i] + lost[i];
  const shape = classify(demand);
  const normal = flags.map((f) => f === null);
  const neighbours = (i: number): number | null => {
    const near: number[] = [];
    for (let d = 1; d < n && near.length < 4; d++) {
      if (i - d >= 0 && normal[i - d]) near.push(demand[i - d]);
      if (i + d < n && normal[i + d]) near.push(demand[i + d]);
    }
    return near.length ? medianOf(near) : null;
  };

  const cleaned = [...demand];
  const liftSamples = withLifts ? new Map<string, number[]>() : null;
  for (let i = 0; i < n; i++) {
    const base = flags[i] ? neighbours(i) : null;
    if (base === null) continue;
    if (flags[i] === "stockout") {
      if (!(lost[i] > 0)) cleaned[i] = Math.max(demand[i], base);
    } else {
      if (liftSamples && base > 1e-6) {
        for (const k of kinds[i]) liftSamples.set(k, [...(liftSamples.get(k) ?? []), (raw[i] - base) / base]);
      }
      cleaned[i] = base;
    }
  }

  if (method === "mad" && (shape.pattern === "smooth" || shape.pattern === "erratic") && n >= 8) {
    const idx = flags.flatMap((f, i) => (f === null ? [i] : []));
    // Use loop index `pos` rather than `idx.indexOf(i)` to avoid O(n^2) median windowing (ED-50).
    const local = idx.map((i, pos) =>
      medianOf(idx.slice(Math.max(0, pos - 3), pos + 4).filter((k) => k !== i).map((k) => demand[k])),
    );
    const resid = idx.map((i, j) => demand[i] - local[j]);
    const mid = medianOf(resid);
    const sigma = 1.4826 * medianOf(resid.map((r) => Math.abs(r - mid)));
    if (sigma > 0) {
      idx.forEach((i, j) => {
        const z = resid[j] / sigma;
        // a peak that was also there a season earlier or later is the season, not an outlier
        const yearly = [demand[i - season], demand[i + season]].some((v) => v !== undefined && Math.abs(v - demand[i]) <= 0.25 * demand[i]);
        // the last two periods may be a new level, not a one-off
        if (Math.abs(z) > limit && !yearly && i < n - 2) {
          cleaned[i] = Math.max(0, local[j] + Math.sign(z) * limit * sigma);
          flags[i] = "outlier";
        }
      });
    }
  }

  const lifts: Record<string, number> = {};
  if (liftSamples) for (const [kind, samples] of liftSamples) lifts[kind] = r3(medianOf(samples));
  return { names: names.slice(0, n), flags, cleaned, lifts, ...shape };
}

// ---- series ---------------------------------------------------------------------------------------

/** Re-read values held per model period on another calendar (months shared out into weeks by day). */
function onGrid(values: number[], from: Grid, firstIdx: number, to: Grid): Map<number, number> {
  if (from.grain === to.grain) return new Map(values.map((v, i) => [firstIdx + i, v]));
  const out = new Map<number, number>();
  values.forEach((v, i) => {
    for (const [j, q] of spread(to, from.start(firstIdx + i), from.end(firstIdx + i), v)) out.set(j, (out.get(j) ?? 0) + q);
  });
  return out;
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-GB")} ${word}${n === 1 ? "" : "s"}`;

/** What the forecast took the history to mean, in words a planner can check. */
function basisOf(h: SeriesHistory, out: Grid, planStart: number): string {
  const unit = h.grid.grain;
  const said: Record<Cadence, string> = {
    daily: `Daily sales, added up into ${unit}s.`,
    weekly: unit === "week" && out.grain === "week" ? "Weekly sales." : "Weekly sales, each week shared over its 7 days.",
    monthly: out.grain === "month" ? "Monthly sales." : "Monthly sales, spread over each month's days.",
  };
  const parts = [said[h.cadence]];
  if (h.empty) parts.push(`${plural(h.empty, unit)} with no rows counted as zero sales.`);
  if (h.trimmed) parts.push(`A part ${unit} at the edge of the history is left out.`);
  if (h.grid.end(h.first + h.raw.length - 1) < h.grid.start(h.grid.index(planStart))) {
    parts.push(`Sales on record end ${isoOf(h.dataEnd - 1)}; the plan starts ${isoOf(planStart)}.`);
  }
  if (h.unused) parts.push(`${plural(h.unused, "row")} dated on or after the plan start not used.`);
  return parts.join(" ");
}

interface Draft {
  series: ForecastSeries;
  familyName: string;
  h: SeriesHistory | null;
  events: NonNullable<Dataset["events"]>;
  stat: number[]; // statistical forecast per output period, not rounded
  sigma: number[];
  sigmaOneStep: number | null; // unrounded float for WLS-MinT (ED-53)
  cannibalised: number[];
  cleanedByStart: Map<number, number>;
}

function settingsOf(ds: Dataset) {
  const fs = ds.forecasting;
  return {
    origins: fs?.backtest_origins ?? 6,
    horizon: fs?.backtest_horizon ?? (fs?.period === "month" ? 3 : 8),
    minHistory: fs?.min_history_periods ?? 6,
    metric: fs?.selection_metric ?? "wape",
  };
}

export function runForecast(ds: Dataset): ForecastResult {
  return memoizeEngine("forecast", ds, "", () => runForecastUncached(ds));
}

function runForecastUncached(ds: Dataset): ForecastResult {
  const val = validateDataset(ds);
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const planStart = dayNum(start);
  const horizonDays = ds.settings?.horizon_days ?? 182;
  const period = ds.forecasting?.period ?? "week";
  const out = grid(period, planStart);
  const seasonLength = ds.forecasting?.season_length ?? (period === "month" ? 12 : 52);
  const nPeriods = Math.max(1, out.index(planStart + horizonDays - 1) + 1);
  const horizonEnd = planStart + horizonDays;
  const slots = Array.from({ length: nPeriods }, (_, i) => {
    const s = out.start(i);
    const e = out.end(i);
    // weeks count whole; a month the plan starts or ends inside counts for its days in the plan
    const share = period === "week" ? 1 : (Math.min(e, horizonEnd) - Math.max(s, planStart)) / (e - s);
    return { s, e, share, start: isoOf(s), end: isoOf(e - 1), label: period === "month" ? isoOf(s).slice(0, 7) : `W${i + 1} (${isoOf(s).slice(5)})` };
  });
  const periods = slots.map((p) => p.start);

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

  const fs = ds.forecasting;
  const outlierMethod = fs?.outlier_method ?? "mad";
  const outlierThreshold = fs?.outlier_threshold ?? 3.5;
  const z = normalQuantile(0.5 + (fs?.interval ?? 0.8) / 2);
  const settings = settingsOf(ds);
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const familyOf = (id: string) => prodById.get(id)?.family || prodById.get(id)?.type || "General";

  // ---- ABC by revenue (by units when nothing is priced) ----
  const histories = buildHistory(ds, period, planStart);
  const keyOf = (x: { location: string; product: string }) => tupleKey(x.location, x.product);
  const revenueOf = new Map(
    histories.map((h) => {
      const price = sellingPriceOf(ds, h.location, h.product) ?? prodById.get(h.product)?.price ?? 0;
      return [keyOf(h), h.raw.reduce((a, b) => a + b, 0) * price];
    }),
  );
  const priced = [...revenueOf.values()].some((v) => v > 0);
  const weight = (h: SeriesHistory) => (priced ? revenueOf.get(keyOf(h))! : h.raw.reduce((a, b) => a + b, 0));
  histories.sort((a, b) => weight(b) - weight(a) || a.location.localeCompare(b.location) || a.product.localeCompare(b.product));
  const grand = histories.reduce((s, h) => s + weight(h), 0) || 1;
  const abcA = fs?.abc_a ?? 0.8;
  const abcB = fs?.abc_b ?? 0.95;

  let absErr = 0;
  let naiveErr = 0;
  let signedErr = 0;
  let actSum = 0;
  let cum = 0;

  const drafts: Draft[] = histories.map((h) => {
    // the class is set by where a series starts in the ranking, so the biggest one is always A
    const before = cum / grand;
    cum += weight(h);
    const abc: "A" | "B" | "C" = before < abcA ? "A" : before < abcB ? "B" : "C";

    const g = h.grid;
    // Scope season_length to its configured cadence so weekly season_length=52 never leaks into monthly series (ED-11).
    const season = g.grain === period ? (fs?.season_length ?? (g.grain === "month" ? 12 : 52)) : (g.grain === "month" ? 12 : 52);
    const meta = cleanseMeta(ds, h);
    const c = cleanseRange(h.raw, h.lost, meta.names, meta.kinds, meta.baseFlags, h.raw.length, season, outlierMethod, outlierThreshold, true);
    const y = c.cleaned;
    const rawDemand = h.raw.map((v, i) => v + h.lost[i]);
    const n = y.length;
    const endIdx = h.first + n; // first model period after the history
    const lastSlot = slots[nPeriods - 1].e;
    const steps = Math.max(1, g.index(lastSlot - 1) - endIdx + 1);
    const promo = c.names.map((e) => (e.length ? 1 : 0));
    // daily or weekly sales added up into months are compared per day, so a short February is not a fall in demand
    const length = (i: number) => (g.grain === "month" && h.cadence !== "monthly" ? (g.end(i) - g.start(i)) / (365.25 / 12) : 1);
    const rawPerDay = rawDemand.map((v, i) => v / length(h.first + i));
    const cleanPerDay = y.map((v, i) => v / length(h.first + i));
    const cleanTrain = (len: number) =>
      cleanseRange(h.raw, h.lost, meta.names, meta.kinds, meta.baseFlags, len, season, outlierMethod, outlierThreshold, false)
        .cleaned.map((v, i) => v / length(h.first + i));
    const comp = compete(rawPerDay, promo, steps, season, c.pattern, settings, cleanPerDay, cleanTrain);
    const ch = comp.champion;
    comp.forecast = comp.forecast.map((v, t) => v * length(endIdx + t));
    comp.sigma = comp.sigma.map((v, t) => v * length(endIdx + t));
    if (comp.sigmaOneStep !== null) comp.sigmaOneStep *= length(endIdx);
    for (const s of comp.scores) s.preds = s.preds.map((p, o) => p.map((v, t) => v * length(h.first + comp.origins[o] + t)));

    // Model periods (which may be months) shared out into the forecast periods
    const future = onGrid(comp.forecast, g, endIdx, out);
    const stat = slots.map((_, i) => future.get(i) ?? 0);
    const spreadSigma = slots.map((p) => {
      let v = 0;
      for (let t = g.index(p.s); t <= g.index(p.e - 1); t++) {
        const share = Math.max(0, Math.min(p.e, g.end(t)) - Math.max(p.s, g.start(t))) / (g.end(t) - g.start(t));
        // errors of separate days taken as independent: a slice of a period carries the root of its share
        v += (comp.sigma[Math.max(0, t - endIdx)] ?? 0) ** 2 * (g.grain === out.grain ? share ** 2 : share);
      }
      return Math.sqrt(v);
    });

    const rawOut = onGrid(h.raw, g, h.first, out);
    const rawDemandOut = onGrid(rawDemand, g, h.first, out);
    const cleanOut = onGrid(y, g, h.first, out);
    // only periods the sales cover in full: a part week would look like a fall in sales
    const covered = (i: number) => out.start(i) >= g.start(h.first) && out.end(i) <= g.end(h.first + n - 1);
    const historyPts = [...cleanOut.keys()]
      .sort((a, b) => a - b)
      .filter((i) => g.grain === out.grain || covered(i))
      .map((i) => {
        const j = Math.max(0, Math.min(n - 1, g.index(out.start(i)) - h.first));
        const s = isoOf(out.start(i));
        return { start: s, label: period === "month" ? s.slice(0, 7) : s, raw: r2(rawOut.get(i)!), cleaned: r2(cleanOut.get(i)!), flag: c.flags[j], events: c.names[j] };
      });

    const backtest: ForecastSeries["backtest"] = [];
    if (ch) {
      for (let t = 0; t < ch.preds[0].length; t++) {
        const at = new Map(comp.origins.map((o, k) => [h.first + o + t, { f: ch.preds[k][t], origin: o }]));
        const values = new Map<number, number>();
        for (const [idx, v] of at) for (const [i, q] of onGrid([v.f], g, idx, out)) values.set(i, (values.get(i) ?? 0) + q);
        for (const [i, f] of values) {
          // a forecast period counts once every model period in it was backtested
          const from = g.index(out.start(i));
          const to = g.index(out.end(i) - 1);
          let whole = rawDemandOut.has(i);
          for (let m = from; m <= to; m++) whole &&= at.has(m);
          if (whole) backtest.push({ origin: at.get(from)!.origin, step: t + 1, start: isoOf(out.start(i)), actual: r2(rawDemandOut.get(i)!), forecast: r2(f) });
        }
      }
      const actual = comp.origins.flatMap((o) => rawDemand.slice(o, o + ch.preds[0].length));
      const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);
      const miss = (preds: number[][]) => sum(preds.flat().map((p, i) => Math.abs(p - actual[i])));
      absErr += miss(ch.preds);
      signedErr += sum(ch.preds.flat()) - sum(actual);
      actSum += sum(actual);
      naiveErr += miss(comp.scores.find((s) => s.model === "naive")!.preds);
    }

    const level = mean(y.slice(-season));
    const errorCv = comp.sigmaOneStep !== null && level > 0 ? comp.sigmaOneStep / level : mean(y) > 0 && n > 1 ? sd(y) / mean(y) : 0;
    const xyz: "X" | "Y" | "Z" = errorCv < (fs?.xyz_x ?? 0.5) ? "X" : errorCv < (fs?.xyz_y ?? 1) ? "Y" : "Z";
    const naive = comp.scores.find((s) => s.model === "naive")!;
    const modelDays = g.grain === "month" ? 365.25 / 12 : 7;

    const notes: string[] = [];
    if (!ch) notes.push(`Only ${plural(n, `${g.grain}`)} of history: no models compared, the forecast is the average. Add history or a new-product rule.`);
    if (g.grain !== out.grain && ch) notes.push("Accuracy is measured on monthly totals.");
    if (comp.nonFinite.length) {
      notes.push(`Non-finite forecast output from ${comp.nonFinite.join(", ")}: excluded from selection${comp.forecastNonFinite ? " and clamped to 0" : ""}.`);
    }

    let mlSummary: ForecastSeries["ml_summary"];
    if (ch) {
      const elig = comp.scores.filter((s) => s.eligible);
      const bestMl = elig.find((s) => s.family === "ml");
      const bestStat = elig.find((s) => s.family !== "ml" && s.family !== "ensemble");
      mlSummary = {
        best_ml_model: bestMl?.model ?? null,
        best_ml_label: bestMl?.label ?? null,
        best_ml_wape: bestMl?.wape ?? null,
        best_stat_model: bestStat?.model ?? null,
        best_stat_label: bestStat?.label ?? null,
        best_stat_wape: bestStat?.wape ?? null,
        ml_lift_pts: bestMl?.wape != null && bestStat?.wape != null ? Math.round((bestStat.wape - bestMl.wape) * 1000) / 10 : null,
        stack_weights: comp.stackWeights,
      };
    }

    const series: ForecastSeries = {
      key: h.key,
      location: h.location,
      product: h.product,
      segment: {
        abc,
        xyz,
        pattern: c.pattern,
        lifecycle: n < settings.minHistory ? "new" : y.slice(-8).every((v) => v === 0) ? "inactive" : "mature",
        revenue: Math.round(revenueOf.get(keyOf(h))!),
        revenue_share: Math.round((weight(h) / grand) * 10000) / 10000,
        adi: r2(c.adi),
        cv2: r2(c.cv2),
        error_cv: r2(errorCv),
        suggested_service_level: suggestedService(ds, abc, xyz),
      },
      history: historyPts,
      leaderboard: comp.scores.map((s, i) => ({
        model: s.model, label: s.label, family: s.family, eligible: s.eligible, reason: s.reason,
        mae: s.mae, rmse: s.rmse, mase: s.mase, wape: s.wape, bias: s.bias, rank: s.eligible ? i + 1 : null,
      })),
      champion: ch?.model ?? null,
      champion_label: ch?.label ?? `Average of ${plural(n, g.grain)}`,
      fva: ch && naive.wape !== null && ch.wape !== null ? r3(naive.wape - ch.wape) : null,
      backtest,
      forecast: [],
      lifts: c.lifts,
      sigma_one_step: comp.sigmaOneStep === null ? null : r2(comp.sigmaOneStep),
      demand_cv_weekly: errorCv > 0 ? r2(errorCv * Math.sqrt(modelDays / 7)) : 0,
      basis: basisOf(h, out, planStart) + yearBefore(h, planStart, horizonDays),
      notes,
      feature_importance: n >= 10 ? fitGbdt(y, promo, n >= season + 2 ? season : 4).featureImportances.slice(0, 8) : [],
      ml_summary: mlSummary,
    };

    return {
      series,
      familyName: familyOf(h.product),
      h,
      events: meta.events,
      stat,
      sigma: spreadSigma,
      sigmaOneStep: comp.sigmaOneStep,
      cannibalised: flat(0, nPeriods),
      cleanedByStart: cleanOut,
    };
  });

  // ---- WLS-MinT reconciliation of each family's series with a forecast of the family's total ----
  // Only products somebody put in one family: those without one have nothing in common to learn from.
  const byFamily = new Map<string, Draft[]>();
  for (const d of drafts) if (prodById.get(d.series.product)?.family?.trim()) byFamily.set(d.familyName, [...(byFamily.get(d.familyName) ?? []), d]);
  for (const members of byFamily.values()) {
    const hs = members.map((m) => m.h!);
    // only series on one calendar with history to the same day add up to a family history
    if (members.length < 2 || hs.some((h) => h.grid.grain !== out.grain || h.dataEnd !== hs[0].dataEnd)) continue;
    const total = new Map<number, number>();
    for (const m of members) for (const [i, v] of m.cleanedByStart) total.set(i, (total.get(i) ?? 0) + v);
    const first = Math.min(...total.keys());
    const endIdx = Math.max(...total.keys()) + 1;
    const y = Array.from({ length: endIdx - first }, (_, i) => total.get(first + i) ?? 0);
    if (y.length < settings.minHistory) continue;
    const fam = compete(y, [], Math.max(1, nPeriods - endIdx), seasonLength, classify(y).pattern, settings);
    if (!fam.champion) continue;
    const wF = Math.max(1e-3, fam.sigmaOneStep! ** 2);
    // Use unrounded float sigmaOneStep internally for WLS-MinT weights (ED-53).
    const childW = members.map((m) => Math.max(1e-3, (m.sigmaOneStep ?? 0) ** 2));
    const sumW = childW.reduce((s, w) => s + w, 0);
    for (let t = 0; t < nPeriods; t++) {
      const sumChild = members.reduce((s, m) => s + m.stat[t], 0);
      const diff = (fam.forecast[t - endIdx] ?? 0) - sumChild;
      const raw = members.map((m, i) => Math.max(0, m.stat[t] + (childW[i] / (wF + sumW)) * diff));
      const rawSum = raw.reduce((s, x) => s + x, 0);
      const target = Math.max(0, sumChild + (sumW / (wF + sumW)) * diff);
      members.forEach((m, i) => (m.stat[t] = rawSum > 1e-6 ? (raw[i] * target) / rawSum : 0));
    }
  }

  // ---- New products: a like product's forecast, scaled and ramped up from the launch ----
  const draftByTuple = new Map(drafts.map((d) => [keyOf(d.series), d]));
  for (const rule of ds.npi ?? []) {
    const key = `${rule.location}|${rule.product}`;
    const tKey = tupleKey(rule.location, rule.product);
    const existing = draftByTuple.get(tKey);
    if (existing && existing.series.history.length >= settings.minHistory) {
      existing.series.notes.push("New-product rule ignored: there is enough history for a statistical forecast.");
      continue;
    }
    const likeTKey = tupleKey(rule.like_location || rule.location, rule.like_product);
    const like = draftByTuple.get(likeTKey);
    const notes: string[] = [];
    const launch = dayNum(rule.launch_date);
    const stat = flat(0, nPeriods);
    const sigma = flat(0, nPeriods);
    if (!like) notes.push(`${rule.like_product} has no sales history here: the new-product forecast is zero.`);
    else {
      let j = 0;
      slots.forEach((p, i) => {
        if (p.e <= launch) return;
        j++;
        const ramp = rule.ramp_periods > 0 ? Math.min(1, j / rule.ramp_periods) : 1;
        const live = (p.e - Math.max(p.s, launch)) / (p.e - p.s);
        stat[i] = like.stat[i] * rule.scale * ramp * live;
        sigma[i] = like.sigma[i] * rule.scale * ramp * live;
        if (like.series.location === rule.location) {
          // Cap total cannibalisation against the like product's forecast (ED-34).
          like.cannibalised[i] = Math.min(like.stat[i], like.cannibalised[i] + (rule.cannibalisation ?? 0) * stat[i]);
        }
      });
    }
    const series: ForecastSeries = {
      key,
      location: rule.location,
      product: rule.product,
      segment: {
        abc: "C", xyz: "Z", pattern: "none", lifecycle: "npi", revenue: existing?.series.segment.revenue ?? 0,
        revenue_share: 0, adi: 0, cv2: 0, error_cv: 0, suggested_service_level: suggestedService(ds, "C", "Z"),
      },
      history: existing?.series.history ?? [],
      leaderboard: [],
      champion: null,
      champion_label: `New product: ${Math.round(rule.scale * 100)}% of ${rule.like_product}, from ${rule.launch_date}`,
      fva: null,
      backtest: [],
      forecast: [],
      lifts: existing?.series.lifts ?? {},
      sigma_one_step: null,
      demand_cv_weekly: null,
      basis: `No sales history of its own: ${Math.round(rule.scale * 100)}% of ${rule.like_product}${rule.ramp_periods > 0 ? `, built up over ${plural(rule.ramp_periods, period)}` : ""}.`,
      notes,
      feature_importance: [],
    };
    const events = (ds.events ?? []).filter(
      (ev) => (!ev.products?.length || ev.products.includes(rule.product)) && (!ev.locations?.length || ev.locations.includes(rule.location)),
    );
    const draft: Draft = {
      series,
      familyName: familyOf(rule.product),
      h: null,
      events,
      stat,
      sigma,
      sigmaOneStep: null,
      cannibalised: flat(0, nPeriods),
      cleanedByStart: new Map(),
    };
    if (existing) drafts[drafts.indexOf(existing)] = draft;
    else drafts.push(draft);
    draftByTuple.set(tKey, draft);
  }

  // ---- Events, overrides and whole units ----
  for (const d of drafts) {
    const overrides = (ds.overrides ?? []).filter((o) => o.location === d.series.location && o.product === d.series.product);
    // whole units whose running total stays within half a unit of the exact one
    const whole = () => {
      let exact = 0;
      let done = 0;
      return (v: number) => {
        exact += v;
        const q = Math.max(0, Math.round(exact - done));
        done += q;
        return q;
      };
    };
    const statUnits = whole();
    const releaseUnits = whole();
    d.series.forecast = slots.map((p, i): ForecastPoint => {
      const futEvs = d.events.filter((ev) => ev.start <= p.end && ev.end >= p.start);
      let factor = 1;
      for (const ev of futEvs) {
        const lift = ev.lift ?? d.series.lifts[ev.kind ?? "promo"] ?? 0;
        // a week takes the whole lift; a month takes it for the days the event covers
        const part = period === "week" ? 1 : (Math.min(p.e, dayNum(ev.end) + 1) - Math.max(p.s, dayNum(ev.start))) / (p.e - p.s);
        factor *= Math.max(0, 1 + lift * part);
      }
      const base = Math.max(0, d.stat[i] * factor - d.cannibalised[i]);
      const ov = overrides.find((o) => o.date >= p.start && o.date <= p.end);
      const ovVal = ov ? (ov.qty ?? (ov.change != null ? Math.round(base * (1 + ov.change)) : null)) : null;
      const exact = Math.max(0, ovVal ?? base);
      const released = releaseUnits(exact * p.share);
      const final = p.share >= 1 ? released : Math.round(exact);
      const stat = statUnits(d.stat[i] * p.share);
      const band = Math.round(z * d.sigma[i]);
      return {
        start: p.start,
        end: p.end,
        label: p.label,
        share: r3(p.share),
        statistical: p.share >= 1 ? stat : Math.round(d.stat[i]),
        event_factor: r3(factor),
        events: futEvs.map((ev) => ev.name || ev.id),
        cannibalised: Math.round(d.cannibalised[i]),
        override: ovVal,
        override_reason: ov?.reason ?? "",
        override_author: ov?.author ?? "",
        final,
        lower: Math.max(0, final - band),
        upper: final + band,
        released_qty: released,
      };
    });
  }

  // ---- Family totals and top-down family overrides (series with their own override keep it) ----
  const setFinal = (pt: ForecastPoint, qty: number) => {
    const band = pt.upper - pt.final;
    pt.final = qty;
    pt.released_qty = Math.round(qty * pt.share);
    pt.lower = Math.max(0, qty - band);
    pt.upper = qty + band;
  };
  const disaggregateOverride = (subset: ForecastSeries[], t: number, target: number, reason: string) => {
    const free = subset.filter((m) => m.forecast[t].override === null);
    if (!free.length) return;
    const locked = subset.filter((m) => m.forecast[t].override !== null).reduce((s, m) => s + m.forecast[t].final, 0);
    const budget = Math.max(0, target - locked);
    const base = free.reduce((s, m) => s + m.forecast[t].final, 0);
    let given = 0;
    free.forEach((m, i) => {
      const pt = m.forecast[t];
      const q = Math.max(0, Math.round(i === free.length - 1 ? budget - given : budget * (base > 0 ? pt.final / base : 1 / free.length)));
      given += q;
      setFinal(pt, q);
      if (!pt.override_reason) pt.override_reason = reason;
    });
  };
  const families = new Map<string, ForecastSeries[]>();
  for (const d of drafts) families.set(d.familyName, [...(families.get(d.familyName) ?? []), d.series]);
  const familiesOut: FamilyPlan[] = [...families.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([family, members]) => ({
      family,
      series: members.length,
      periods: slots.map((p, t) => {
        const statSum = members.reduce((s, m) => s + Math.round(m.forecast[t].statistical * m.forecast[t].event_factor), 0);
        const fovs = (ds.family_overrides ?? []).filter((o) => o.family === family && o.date >= p.start && o.date <= p.end);
        const fov = fovs.find((o) => !o.location);
        const target =
          fov == null ? null : fov.qty != null ? Math.max(0, fov.qty) : fov.change != null ? Math.max(0, Math.round(statSum * (1 + fov.change))) : null;
        if (target !== null) disaggregateOverride(members, t, target, `Reconciled from ${family} override`);
        // Apply location-scoped family overrides after global so they take precedence on their location (ED-34).
        const seenLocs = new Set<string>();
        let locOverridden = false;
        for (const locFov of fovs) {
          if (!locFov.location || seenLocs.has(locFov.location)) continue;
          seenLocs.add(locFov.location);
          const locMembers = members.filter((m) => m.location === locFov.location);
          if (!locMembers.length) continue;
          const locStatSum = locMembers.reduce((s, m) => s + Math.round(m.forecast[t].statistical * m.forecast[t].event_factor), 0);
          const locTarget = locFov.qty != null
            ? Math.max(0, locFov.qty)
            : locFov.change != null
              ? Math.max(0, Math.round(locStatSum * (1 + locFov.change)))
              : null;
          if (locTarget !== null) {
            disaggregateOverride(locMembers, t, locTarget, `Reconciled from ${family} (${locFov.location}) override`);
            locOverridden = true;
          }
        }
        return {
          start: p.start,
          end: p.end,
          label: p.label,
          statistical: Math.round(statSum),
          final: Math.round(members.reduce((s, m) => s + m.forecast[t].final, 0)),
          overridden: target !== null || locOverridden || members.some((m) => m.forecast[t].override !== null),
          override: target === null ? null : Math.round(target),
        };
      }),
    }));

  const series = drafts.map((d) => d.series);
  const champions: Record<string, number> = {};
  const abcCounts: Record<string, number> = {};
  const patCounts: Record<string, number> = {};
  let totalFinal = 0;
  let totalHigh = 0;
  for (const s of series) {
    const champ = s.champion ?? (s.segment.lifecycle === "npi" ? "npi" : "average");
    champions[champ] = (champions[champ] ?? 0) + 1;
    abcCounts[s.segment.abc] = (abcCounts[s.segment.abc] ?? 0) + 1;
    patCounts[s.segment.pattern] = (patCounts[s.segment.pattern] ?? 0) + 1;
    for (const pt of s.forecast) {
      totalFinal += pt.released_qty;
      totalHigh += Math.max(pt.released_qty, pt.upper * pt.share);
    }
  }

  return {
    ok: true,
    period,
    season_length: seasonLength,
    periods,
    issues: val.issues,
    series,
    summary: {
      series: series.length,
      wape: actSum > 0 ? r3(absErr / actSum) : null,
      bias: actSum > 0 ? r3(signedErr / actSum) : null,
      fva: actSum > 0 ? r3((naiveErr - absErr) / actSum) : null,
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

/** The forecast of several series added together, made from their summed history (for hierarchy levels). */
export function forecastTotal(ds: Dataset, members: ForecastSeries[]): { qty: number; sigma: number } | null {
  const byStart = new Map<string, number>();
  for (const m of members) for (const h of m.history) byStart.set(h.start, (byStart.get(h.start) ?? 0) + h.cleaned);
  if (!byStart.size) return null;
  const starts = [...byStart.keys()].sort();
  const planStart = dayNum(ds.settings.planning_start);
  const g = grid(ds.forecasting?.period ?? "week", planStart);
  const first = g.index(dayNum(starts[0]));
  const endIdx = g.index(dayNum(starts[starts.length - 1])) + 1;
  const y = Array.from({ length: endIdx - first }, (_, i) => byStart.get(isoOf(g.start(first + i))) ?? 0);
  const periods = g.index(planStart + ds.settings.horizon_days - 1) + 1;
  const season = ds.forecasting?.season_length ?? (g.grain === "month" ? 12 : 52);
  const comp = compete(y, [], Math.max(1, periods - endIdx), season, classify(y).pattern, settingsOf(ds));
  const qty = comp.forecast.slice(Math.max(0, -endIdx)).reduce((a, b) => a + b, 0);
  return { qty, sigma: comp.sigmaOneStep ?? 0 };
}

/** What sold on the same dates a year before the forecast, where the history covers them. */
function yearBefore(h: SeriesHistory, planStart: number, days: number): string {
  const g = h.grid;
  const from = planStart - 364;
  const to = from + Math.min(days, 364);
  if (from < g.start(h.first) || to > g.end(h.first + h.raw.length - 1)) return "";
  let sold = 0;
  h.raw.forEach((q, i) => {
    const s = g.start(h.first + i);
    const e = g.end(h.first + i);
    sold += (q * Math.max(0, Math.min(e, to) - Math.max(s, from))) / (e - s);
  });
  return ` A year earlier, the same ${days > 364 ? 364 : days} days sold ${Math.round(sold).toLocaleString("en-GB")}.`;
}

/** Inverse of the standard normal distribution (Abramowitz & Stegun 26.2.23), for the forecast range. */
function normalQuantile(p: number): number {
  const t = Math.sqrt(-2 * Math.log(1 - Math.min(0.999, Math.max(0.5, p))));
  return t - (2.515517 + 0.802853 * t + 0.010328 * t * t) / (1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t);
}

/**
 * Write the forecast into demand as forecast records. Records of the released series inside the forecast
 * window are replaced, as are records an earlier release wrote for series that no longer have a forecast.
 * Forecasts typed or uploaded for anything else, and sales orders, stay.
 */
export function releaseForecast(ds: Dataset, keys?: string[] | null) {
  const fc = runForecast(ds);
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [tupleKey(lp.location, lp.product), lp]));
  const start = ds.settings?.planning_start ?? fc.periods[0];
  const last = fc.series[0]?.forecast[fc.periods.length - 1]?.end ?? null;
  const picked = fc.series.filter((s) => !keys || keys.includes(s.key));
  // a customer's place without a policy of its own goes by the place that supplies it, as in the plan
  const plan = canonicalPlanInput(ds);
  const mto = new Set(picked.filter((s) => plan.demandLp(nodeKey(s.location, s.product)).strategy === "MTO").map((s) => tupleKey(s.location, s.product)));
  const chosen = picked.filter((s) => !mto.has(tupleKey(s.location, s.product)));
  const releasedKeys = new Set(chosen.map((s) => tupleKey(s.location, s.product)));

  const gone = new Map<string, { location: string; product: string }>();
  const typed = new Map<string, { location: string; product: string; records: number; qty: number }>();
  let replaced = 0;
  const kept = (next.demand ?? []).filter((d) => {
    if (d.kind !== "forecast") return true;
    const key = tupleKey(d.location, d.product);
    const inWindow = last !== null && d.date <= last && d.date >= start;
    // what an earlier release wrote goes whatever its date; what a planner typed only inside the window
    if (releasedKeys.has(key) || mto.has(key)) {
      if (!d.released && !inWindow) return true;
      if (!d.released) {
        const t = typed.get(key) ?? { location: d.location, product: d.product, records: 0, qty: 0 };
        typed.set(key, { ...t, records: t.records + 1, qty: t.qty + d.qty });
      }
    } else if (!keys && d.released) {
      gone.set(key, { location: d.location, product: d.product });
    } else return true;
    replaced++;
    return false;
  });

  // Start FC-XXXX numbering past existing kept demand IDs to avoid duplicate IDs on partial releases (ED-34).
  const usedIds = new Set<string>();
  let idx = 1;
  for (const d of kept) {
    if (!d.id) continue;
    usedIds.add(d.id);
    const m = /^FC-(\d+)$/.exec(d.id);
    if (m && Number(m[1]) >= idx) idx = Number(m[1]) + 1;
  }
  const nextId = () => {
    let candidate = `FC-${String(idx++).padStart(4, "0")}`;
    while (usedIds.has(candidate)) candidate = `FC-${String(idx++).padStart(4, "0")}`;
    usedIds.add(candidate);
    return candidate;
  };

  const added: NonNullable<Dataset["demand"]> = [];
  const cvSuggestions: { location: string; product: string; current: number | null; suggested: number }[] = [];
  for (const s of chosen) {
    const lp = lpByKey.get(tupleKey(s.location, s.product));
    if (s.demand_cv_weekly != null && s.demand_cv_weekly > 0) {
      cvSuggestions.push({ location: s.location, product: s.product, current: lp?.safety_stock?.demand_cv ?? null, suggested: s.demand_cv_weekly });
    }
    for (const pt of s.forecast) {
      if (pt.released_qty <= 0) continue;
      const date = pt.start < start ? start : pt.start;
      added.push({
        id: nextId(),
        kind: "forecast",
        location: s.location,
        product: s.product,
        date,
        qty: pt.released_qty,
        period_days: Math.max(1, Math.round(pt.share * (dayNum(pt.end) + 1 - dayNum(pt.start)))),
        priority: 5,
        complete_delivery: false,
        customer_ref: "",
        discount: 0,
        released: true,
        made_on: start,
      });
    }
  }

  next.demand = [...kept, ...added];
  return {
    dataset: next,
    patch: null,
    release: {
      replaced,
      records: added.length,
      written: added.length,
      series: chosen.length,
      total_qty: added.reduce((s, r) => s + r.qty, 0),
      from_date: fc.periods[0] ?? null,
      to_date: fc.periods[fc.periods.length - 1] ?? null,
      dropped: [...gone.values()],
      typed_replaced: [...typed.values()],
      made_to_order: picked.filter((s) => mto.has(tupleKey(s.location, s.product))).map((s) => ({ location: s.location, product: s.product })),
      cv_suggestions: cvSuggestions,
      notes: [],
    },
  };
}

export function runValueAdd(ds: Dataset): ValueAdd {
  const recs = measured(ds);
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const sorted = [...recs].sort((a, b) => a.start.localeCompare(b.start));
  const lag = Math.max(0, Math.round(ds.forecasting?.fva_lag ?? 1));
  const naiveLag = Math.max(1, lag);
  const periodKind = ds.forecasting?.period ?? "week";

  // Pre-index history rows by tupleKey so prior-period sums run fast without delimiter collisions (ED-8, ED-35).
  const histBySeries = new Map<string, { start: number; end: number; days: number; qty: number }[]>();
  for (const h of ds.history ?? []) {
    if (!isDay(h.date)) continue;
    const hStart = dayNum(h.date);
    const days = !h.from_journal && h.period_days != null && Number.isFinite(h.period_days) && h.period_days > 1
      ? Math.round(h.period_days)
      : 1;
    const sk = tupleKey(h.location, h.product);
    const list = histBySeries.get(sk);
    const entry = { start: hStart, end: hStart + days, days, qty: h.qty };
    if (list) list.push(entry);
    else histBySeries.set(sk, [entry]);
  }

  // Prior period window matching fva_lag (handles inclusive 6-day Mon-Sun and half-open 7-day spans).
  const priorWindow = (r: (typeof sorted)[number]): [number, number] | null => {
    if (!isDay(r.start)) return null;
    const rStart = dayNum(r.start);
    if (periodKind === "month") {
      const g = grid("month", rStart);
      return [g.start(-naiveLag), g.end(-naiveLag)];
    }
    const rawSpan = isDay(r.end) ? Math.max(1, dayNum(r.end) - rStart) : 7;
    const spanDays = rawSpan === 6 ? 7 : rawSpan;
    return [rStart - naiveLag * spanDays, rStart - (naiveLag - 1) * spanDays];
  };

  // Sum sales history across the entire prior forecast period (not just .at(-1)?.qty; ED-8).
  const salesBefore = (sk: string, win: [number, number]): number | undefined => {
    const rows = histBySeries.get(sk);
    if (!rows?.length) return undefined;
    const [wStart, wEnd] = win;
    let sum = 0;
    let found = false;
    for (const h of rows) {
      const overlap = Math.min(wEnd, h.end) - Math.max(wStart, h.start);
      if (overlap > 0) {
        sum += h.qty * (overlap / h.days);
        found = true;
      }
    }
    return found ? Math.max(0, sum) : undefined;
  };

  const prevRecsBySeries = new Map<string, { start: number; actual: number }[]>();
  const enriched = sorted.flatMap((r) => {
    const sk = tupleKey(r.location, r.product);
    const win = priorWindow(r);
    const prevList = prevRecsBySeries.get(sk) ?? [];
    // Match an earlier measured period at the requested lag (within 1 day tolerance for inclusive/exclusive end dates).
    const lagged = win ? prevList.find((p) => Math.abs(p.start - win[0]) <= 1) : undefined;
    const naive = lagged !== undefined ? lagged.actual : (win ? salesBefore(sk, win) : undefined);
    if (isDay(r.start)) {
      prevList.push({ start: dayNum(r.start), actual: r.actual });
      prevRecsBySeries.set(sk, prevList);
    }
    return naive === undefined ? [] : [{ ...r, naive }];
  });
  const firsts = sorted.length - enriched.length;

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
      // Adjustments and planner overrides are not persisted separately on AccuracyRecord; report null rather than fake 0 value-add (ED-8).
      layers: [
        { layer: "naive" as const, label: `Naive (lag-${naiveLag})`, forecast: Math.round(naiveSum), wape: wapeNaive, bias: biasNaive, value_add: 0 },
        { layer: "statistical" as const, label: "Statistical", forecast: Math.round(fcSum), wape: wapeFc, bias: biasFc, value_add: statVa },
        { layer: "adjusted" as const, label: "Events and new products (not tracked separately)", forecast: Math.round(fcSum), wape: null, bias: null, value_add: null },
        { layer: "final" as const, label: "Consensus (final, not tracked separately)", forecast: Math.round(fcSum), wape: null, bias: null, value_add: null },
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
        final_wape: null,
      };
    });

  const trackingLimit = 4;
  const bySeries = new Map<string, typeof enriched>();
  for (const r of enriched) {
    const sk = tupleKey(r.location, r.product);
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

  const notes: string[] = [];
  if (firsts > 0) notes.push(`${plural(firsts, "period")} with no earlier sales left out: there is no naive forecast to compare with.`);
  notes.push("Event/new-product adjustments and planner overrides are not persisted separately per period, so their value-add is not measured.");

  return {
    period: periodKind,
    lag,
    measured_to: sorted.length > 0 ? sorted[sorted.length - 1].end : (ds.settings?.planning_start ?? null),
    measured: enriched.length,
    waiting: 0,
    total: buildGroup("all", "All series", enriched),
    families,
    planners: [],
    periods,
    costly: [],
    tracking,
    tracking_limit: trackingLimit,
    biased: biasedCount,
    notes,
  };
}
