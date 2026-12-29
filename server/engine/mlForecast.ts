/**
 * Phase 6.1 — Advanced Statistical & Pure-TypeScript Machine Learning Forecasting Models
 * Zero external dependencies, deterministic, sub-20ms per series.
 *
 * Includes:
 *  - Statistical:
 *      1. Theta Method (M3/M4 benchmark winner)
 *      2. Seasonal AR(p) / SARIMA(p,1,0)(1,0,0)_s
 *      3. STL Decomposition + Damped ETS
 *      4. Holt-Winters Multiplicative
 *  - Machine Learning (11 lag/rolling/calendar/event features):
 *      5. Gradient Boosted Decision Trees (XGBoost/LightGBM-style regularized CART + split-gain feature importance)
 *      6. Random Forest Regressor (24 bagged feature-subsampled CART trees)
 *      7. Ridge Lag Autoregressive ML (standardized L2 feature regression)
 *  - Meta-Ensemble:
 *      8. Dynamic CV-Stacked Meta-Ensemble (non-negative constrained Ridge stacker on out-of-sample backtests)
 */

export interface MlFeatureImportance {
  feature: string;
  label: string;
  importance: number; // 0..1, sums to 1.0
}

export const ML_FEATURES = [
  { key: "lag_1", label: "Last period sales (Lag 1)" },
  { key: "lag_2", label: "2 periods ago (Lag 2)" },
  { key: "lag_4", label: "4 periods ago (Lag 4)" },
  { key: "lag_s", label: "Same seasonal phase" },
  { key: "roll_mean_4", label: "4-period moving average" },
  { key: "roll_std_4", label: "4-period demand volatility" },
  { key: "momentum", label: "Short-term momentum" },
  { key: "trend_t", label: "Linear time trend" },
  { key: "sin_s", label: "Seasonal cycle (sin)" },
  { key: "cos_s", label: "Seasonal cycle (cos)" },
  { key: "promo", label: "Promotion / event flag" },
] as const;

// -----------------------------------------------------------------------------
// Shared Linear Algebra & Deterministic PRNG
// -----------------------------------------------------------------------------

function solveLinear(A: number[][], b: number[]): number[] {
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

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function medianOf(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// -----------------------------------------------------------------------------
// 1. Theta Method (Assimakopoulos & Nikolopoulos — M3/M4 Winner)
// -----------------------------------------------------------------------------

export interface ThetaState {
  level: number;
  slope: number;
  alpha: number;
  n: number;
}

export function fitTheta(train: number[]): ThetaState {
  const n = train.length;
  if (n < 3) {
    return { level: train[n - 1] ?? 0, slope: 0, alpha: 0.3, n };
  }
  // Linear OLS slope on t = 0..n-1
  const meanT = (n - 1) / 2;
  const meanY = train.reduce((s, y) => s + y, 0) / n;
  let num = 0;
  let den = 0;
  for (let t = 0; t < n; t++) {
    const dt = t - meanT;
    num += dt * (train[t] - meanY);
    den += dt * dt;
  }
  const slope = den > 1e-9 ? num / den : 0;

  // Optimize SES alpha on original series (equivalent to theta=2 decomposition with analytical drift)
  let bestAlpha = 0.3;
  let bestErr = Infinity;
  let bestLevel = train[n - 1];
  for (const alpha of [0.1, 0.2, 0.3, 0.4, 0.5, 0.65, 0.8]) {
    let lvl = train[0];
    let err = 0;
    for (let t = 1; t < n; t++) {
      err += Math.abs(train[t] - lvl);
      lvl = alpha * train[t] + (1 - alpha) * lvl;
    }
    if (err < bestErr) {
      bestErr = err;
      bestAlpha = alpha;
      bestLevel = lvl;
    }
  }
  return { level: bestLevel, slope, alpha: bestAlpha, n };
}

export function forecastTheta(state: ThetaState, steps: number): number[] {
  const out: number[] = [];
  const driftBase = (1 - Math.pow(1 - state.alpha, Math.max(1, state.n))) / Math.max(0.05, state.alpha);
  for (let h = 1; h <= steps; h++) {
    // Classic Theta analytical formula: level + 0.5 * slope * (h - 1 + driftBase)
    const pred = state.level + 0.5 * state.slope * (h - 1 + driftBase);
    out.push(Math.max(0, pred));
  }
  return out;
}

// -----------------------------------------------------------------------------
// 2. Seasonal AR(p) / SARIMA(3,1,0)(1,0,0)_s
// -----------------------------------------------------------------------------

export interface SarimaState {
  lags: number[];
  weights: number[];
  intercept: number;
  mean: number;
  maxBound: number;
}

export function fitSarima(train: number[], seasonLen: number): SarimaState {
  const n = train.length;
  const mean = n > 0 ? train.reduce((s, x) => s + x, 0) / n : 0;
  const maxVal = Math.max(1, ...train);
  const maxBound = maxVal * 2.5;

  // First differences d_t = y_t - y_{t-1}
  const diff: number[] = [];
  for (let t = 1; t < n; t++) diff.push(train[t] - train[t - 1]);

  const lags = [1, 2];
  if (diff.length >= 6) lags.push(3);
  if (seasonLen >= 4 && diff.length > seasonLen + 2) lags.push(seasonLen);
  const maxLag = Math.max(...lags);

  if (diff.length <= maxLag + 2) {
    return { lags: [1], weights: [0], intercept: 0, mean, maxBound };
  }

  const p = lags.length + 1; // intercept + AR lags
  const XtX: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xty: number[] = new Array(p).fill(0);

  for (let t = maxLag; t < diff.length; t++) {
    const x = [1, ...lags.map((l) => diff[t - l])];
    const y = diff[t];
    for (let i = 0; i < p; i++) {
      Xty[i] += x[i] * y;
      for (let j = 0; j < p; j++) XtX[i][j] += x[i] * x[j];
    }
  }
  // Scale-invariant L2 regularization guarantees stationarity across small and large unit magnitudes (ED-34).
  const m = Math.max(1, diff.length - maxLag);
  let diffVar = 0;
  for (let t = maxLag; t < diff.length; t++) diffVar += diff[t] * diff[t];
  const diffScale = Math.max(1e-12, diffVar / m);
  for (let i = 1; i < p; i++) XtX[i][i] += 0.1 * m * diffScale;
  XtX[0][0] += 0.05 * m;

  const beta = solveLinear(XtX, Xty);
  const intercept = beta[0] * 0.5; // dampen drift on differenced series
  let weights = beta.slice(1);
  // Enforce stability: sum(|w_i|) <= 0.88
  const l1 = weights.reduce((s, w) => s + Math.abs(w), 0);
  if (l1 > 0.88) {
    const sc = 0.88 / l1;
    weights = weights.map((w) => w * sc);
  }
  return { lags, weights, intercept, mean, maxBound };
}

export function forecastSarima(state: SarimaState, train: number[], steps: number): number[] {
  const n = train.length;
  if (n < 2) return new Array(steps).fill(Math.max(0, train[n - 1] ?? 0));
  const diff: number[] = [];
  for (let t = 1; t < n; t++) diff.push(train[t] - train[t - 1]);
  let lastY = train[n - 1];
  const out: number[] = [];
  for (let h = 0; h < steps; h++) {
    let dHat = state.intercept * Math.pow(0.85, h);
    for (let i = 0; i < state.lags.length; i++) {
      const idx = diff.length - state.lags[i];
      if (idx >= 0) dHat += state.weights[i] * diff[idx];
    }
    const nextY = Math.min(state.maxBound, Math.max(0, lastY + dHat));
    diff.push(nextY - lastY);
    lastY = nextY;
    out.push(nextY);
  }
  return out;
}

// -----------------------------------------------------------------------------
// 3. STL Decomposition + Damped ETS
// -----------------------------------------------------------------------------

export interface StlEtsState {
  s: number;
  seasonals: number[];
  level: number;
  trend: number;
  phi: number;
}

export function fitStlEts(train: number[], s: number): StlEtsState {
  const n = train.length;
  const half = Math.floor(s / 2);

  // Iterative robust STL-style decomposition (2 outer iterations)
  let seasonals = new Array(s).fill(0);
  let deseason = [...train];

  for (let iter = 0; iter < 2; iter++) {
    // Centered moving average trend on deseasonalized series
    const trendArr: number[] = new Array(n).fill(0);
    for (let t = 0; t < n; t++) {
      const lo = Math.max(0, t - half);
      const hi = Math.min(n - 1, t + half);
      let sum = 0;
      for (let j = lo; j <= hi; j++) sum += deseason[j];
      trendArr[t] = sum / (hi - lo + 1);
    }
    // Detrended seasonal medians per cycle phase
    const phaseBuckets: number[][] = Array.from({ length: s }, () => []);
    for (let t = 0; t < n; t++) {
      phaseBuckets[t % s].push(train[t] - trendArr[t]);
    }
    const rawS = phaseBuckets.map((b) => (b.length > 0 ? medianOf(b) : 0));
    const sMean = rawS.reduce((a, b) => a + b, 0) / s;
    seasonals = rawS.map((v) => v - sMean);
    deseason = train.map((y, t) => Math.max(0, y - seasonals[t % s]));
  }

  // Fit Damped Holt ETS on seasonally adjusted series
  const phi = 0.85;
  let bestErr = Infinity;
  let bestLevel = deseason[n - 1] ?? 0;
  let bestTrend = 0;
  for (const alpha of [0.2, 0.4, 0.6]) {
    for (const beta of [0.05, 0.2]) {
      let l = deseason[0] ?? 0;
      let b = n > 1 ? deseason[1] - deseason[0] : 0;
      let err = 0;
      for (let t = 1; t < n; t++) {
        const pred = l + phi * b;
        err += Math.abs(deseason[t] - pred);
        const nextL = alpha * deseason[t] + (1 - alpha) * pred;
        const nextB = beta * (nextL - l) + (1 - beta) * phi * b;
        l = nextL;
        b = nextB;
      }
      if (err < bestErr) {
        bestErr = err;
        bestLevel = l;
        bestTrend = b;
      }
    }
  }

  return { s, seasonals, level: Math.max(0, bestLevel), trend: bestTrend, phi };
}

export function forecastStlEts(state: StlEtsState, trainLen: number, steps: number): number[] {
  const out: number[] = [];
  let dampSum = 0;
  for (let h = 1; h <= steps; h++) {
    dampSum += Math.pow(state.phi, h);
    const idx = (trainLen + h - 1) % state.s;
    out.push(Math.max(0, state.level + dampSum * state.trend + state.seasonals[idx]));
  }
  return out;
}

// -----------------------------------------------------------------------------
// 4. Holt-Winters Multiplicative
// -----------------------------------------------------------------------------

export interface HwMultState {
  level: number;
  trend: number;
  seasonals: number[];
  s: number;
}

export function fitHoltWintersMultiplicative(train: number[], s: number): HwMultState {
  const alpha = 0.28;
  const beta = 0.08;
  const gamma = 0.22;
  const eps = 1e-4;
  const firstLen = Math.min(s, train.length);
  const firstMean = Math.max(eps, firstLen > 0 ? train.slice(0, firstLen).reduce((a, b) => a + b, 0) / firstLen : 0);
  const secondLen = Math.min(s, Math.max(0, train.length - s));
  let level = firstMean;
  let trend = 0;
  if (secondLen === s) {
    const secondMean = Math.max(eps, train.slice(s, 2 * s).reduce((a, b) => a + b, 0) / s);
    trend = (secondMean - firstMean) / s;
  } else if (secondLen > 0) {
    // Matched-pair slope avoids biasing partial 2nd season against full 1st season mean (ED-5).
    let diff = 0;
    for (let i = 0; i < secondLen; i++) diff += Math.max(eps, train[s + i]) - Math.max(eps, train[i]);
    trend = diff / (secondLen * s);
  }
  const seasonals = new Array(s).fill(1);
  for (let i = 0; i < firstLen; i++) {
    seasonals[i] = Math.min(3, Math.max(0.2, Math.max(eps, train[i]) / firstMean));
  }
  for (let t = s; t < train.length; t++) {
    const idx = t % s;
    const prevS = Math.max(0.2, seasonals[idx]);
    const y = Math.max(eps, train[t]);
    const nextL = Math.max(eps, alpha * (y / prevS) + (1 - alpha) * Math.max(eps, level + trend));
    const nextT = beta * (nextL - level) + (1 - beta) * trend;
    seasonals[idx] = Math.min(3, Math.max(0.2, gamma * (y / nextL) + (1 - gamma) * prevS));
    level = nextL;
    trend = nextT;
  }
  return { level, trend, seasonals, s };
}

export function forecastHoltWintersMultiplicative(state: HwMultState, trainLen: number, steps: number): number[] {
  const out: number[] = [];
  for (let h = 1; h <= steps; h++) {
    const idx = (trainLen + h - 1) % state.s;
    const base = Math.max(0, state.level + h * state.trend * 0.65);
    out.push(Math.max(0, base * state.seasonals[idx]));
  }
  return out;
}

// -----------------------------------------------------------------------------
// Shared Lag / Rolling / Calendar / Event Feature Engineering for ML Models
// -----------------------------------------------------------------------------

function buildLagFeatureRow(
  history: number[],
  tIdx: number,
  promoFlag: number,
  seasonLen: number,
  scaleN: number,
): number[] {
  const n = history.length;
  const lag1 = history[n - 1] ?? 0;
  const lag2 = history[n - 2] ?? lag1;
  const lag4 = history[n - 4] ?? lag2;
  const sLag = seasonLen >= 4 ? seasonLen : 4;
  const lagS = history[n - sLag] ?? lag4;

  const w4 = history.slice(-Math.min(4, n));
  const rollMean4 = w4.reduce((s, x) => s + x, 0) / Math.max(1, w4.length);
  const rollVar4 = w4.reduce((s, x) => s + (x - rollMean4) ** 2, 0) / Math.max(1, w4.length);
  const rollStd4 = Math.sqrt(rollVar4);
  const momentum = lag1 - rollMean4;
  const trendT = tIdx / Math.max(1, scaleN);
  const ang = (2 * Math.PI * tIdx) / Math.max(4, sLag);
  return [lag1, lag2, lag4, lagS, rollMean4, rollStd4, momentum, trendT, Math.sin(ang), Math.cos(ang), promoFlag];
}

function buildMlDataset(
  vals: number[],
  promoFlags: number[],
  seasonLen: number,
): { X: number[][]; y: number[] } {
  const startIdx = Math.min(Math.max(4, seasonLen >= 4 && vals.length > seasonLen + 4 ? seasonLen : 4), Math.max(2, vals.length - 4));
  const X: number[][] = [];
  const y: number[] = [];
  for (let t = startIdx; t < vals.length; t++) {
    X.push(buildLagFeatureRow(vals.slice(0, t), t, promoFlags[t] ?? 0, seasonLen, vals.length));
    y.push(vals[t]);
  }
  return { X, y };
}

// -----------------------------------------------------------------------------
// Regularized CART Regression Tree (used by both GBDT and Random Forest)
// -----------------------------------------------------------------------------

interface CartNode {
  leaf: boolean;
  value: number;
  feature?: number;
  threshold?: number;
  left?: CartNode;
  right?: CartNode;
}

function buildCartTree(
  X: number[][],
  residuals: number[],
  indices: number[],
  depth: number,
  maxDepth: number,
  l2Lambda: number,
  minChild: number,
  featureSubset: number[] | null,
  gainTracker: number[] | null,
): CartNode {
  const n = indices.length;
  let sumR = 0;
  for (const idx of indices) sumR += residuals[idx];
  const leafVal = sumR / (n + l2Lambda);

  if (depth >= maxDepth || n < minChild * 2) {
    return { leaf: true, value: leafVal };
  }

  const p = X[0]?.length ?? 0;
  const candidateFeatures = featureSubset ?? Array.from({ length: p }, (_, i) => i);
  const parentScore = (sumR * sumR) / (n + l2Lambda);

  let bestGain = 1e-6;
  let bestFeat = -1;
  let bestThresh = 0;
  let bestLeft: number[] = [];
  let bestRight: number[] = [];

  for (const f of candidateFeatures) {
    // Sort indices by feature value
    const sorted = [...indices].sort((a, b) => X[a][f] - X[b][f]);
    let leftSum = 0;
    let leftCount = 0;
    for (let i = 0; i < sorted.length - 1; i++) {
      const idx = sorted[i];
      const nextIdx = sorted[i + 1];
      leftSum += residuals[idx];
      leftCount++;
      const rightCount = n - leftCount;
      if (leftCount < minChild || rightCount < minChild) continue;
      if (X[idx][f] === X[nextIdx][f]) continue;

      const rightSum = sumR - leftSum;
      const gain =
        (leftSum * leftSum) / (leftCount + l2Lambda) +
        (rightSum * rightSum) / (rightCount + l2Lambda) -
        parentScore;

      if (gain > bestGain) {
        bestGain = gain;
        bestFeat = f;
        bestThresh = (X[idx][f] + X[nextIdx][f]) / 2;
        bestLeft = sorted.slice(0, leftCount);
        bestRight = sorted.slice(leftCount);
      }
    }
  }

  if (bestFeat < 0) {
    return { leaf: true, value: leafVal };
  }

  if (gainTracker) gainTracker[bestFeat] += bestGain;

  return {
    leaf: false,
    value: leafVal,
    feature: bestFeat,
    threshold: bestThresh,
    left: buildCartTree(X, residuals, bestLeft, depth + 1, maxDepth, l2Lambda, minChild, featureSubset, gainTracker),
    right: buildCartTree(X, residuals, bestRight, depth + 1, maxDepth, l2Lambda, minChild, featureSubset, gainTracker),
  };
}

function predictTree(node: CartNode, x: number[]): number {
  let cur = node;
  while (!cur.leaf) {
    cur = x[cur.feature!] <= cur.threshold! ? cur.left! : cur.right!;
  }
  return cur.value;
}

// -----------------------------------------------------------------------------
// 5. Gradient Boosted Decision Trees (XGBoost / LightGBM-style Pure-TS ML)
// -----------------------------------------------------------------------------

export interface GbdtModel {
  baseScore: number;
  learningRate: number;
  trees: CartNode[];
  featureImportances: MlFeatureImportance[];
  seasonLen: number;
  trainLen: number;
  minY: number;
  maxY: number;
}

export function fitGbdt(vals: number[], promoFlags: number[], seasonLen: number): GbdtModel {
  const { X, y } = buildMlDataset(vals, promoFlags, seasonLen);
  const n = y.length;
  const p = ML_FEATURES.length;
  const baseScore = n > 0 ? y.reduce((s, v) => s + v, 0) / n : vals[vals.length - 1] ?? 0;
  const learningRate = 0.18;
  const nTrees = 18;
  const maxDepth = 3;
  const l2Lambda = 1.5;
  const minChild = 2;

  const preds = new Array(n).fill(baseScore);
  const trees: CartNode[] = [];
  const gains = new Array(p).fill(0);
  const allIdx = Array.from({ length: n }, (_, i) => i);

  if (n >= 4) {
    for (let m = 0; m < nTrees; m++) {
      const residuals = y.map((yi, i) => yi - preds[i]);
      const tree = buildCartTree(X, residuals, allIdx, 0, maxDepth, l2Lambda, minChild, null, gains);
      trees.push(tree);
      for (let i = 0; i < n; i++) {
        preds[i] += learningRate * predictTree(tree, X[i]);
      }
    }
  }

  const totalGain = gains.reduce((s, g) => s + g, 0);
  const featureImportances: MlFeatureImportance[] = ML_FEATURES.map((f, i) => ({
    feature: f.key,
    label: f.label,
    importance: totalGain > 1e-9 ? gains[i] / totalGain : i === 0 ? 1 : 0,
  }))
    .sort((a, b) => b.importance - a.importance);

  // Normalize strictly to sum to 1.000
  const normSum = featureImportances.reduce((s, x) => s + x.importance, 0);
  if (normSum > 0) {
    for (const fi of featureImportances) {
      fi.importance = Math.round((fi.importance / normSum) * 1000) / 1000;
    }
  }

  const minY = Math.min(...vals, 0);
  const maxY = Math.max(...vals, 1) * 2.2;
  return { baseScore, learningRate, trees, featureImportances, seasonLen, trainLen: vals.length, minY, maxY };
}

function predictGbdtRow(model: GbdtModel, x: number[]): number {
  let pred = model.baseScore;
  for (const tree of model.trees) {
    pred += model.learningRate * predictTree(tree, x);
  }
  return Math.min(model.maxY, Math.max(0, pred));
}

export function forecastGbdtRecursive(
  model: GbdtModel,
  history: number[],
  steps: number,
  futurePromos: number[] = [],
): number[] {
  const buf = [...history];
  const out: number[] = [];
  for (let h = 0; h < steps; h++) {
    const tIdx = history.length + h;
    const x = buildLagFeatureRow(buf, tIdx, futurePromos[h] ?? 0, model.seasonLen, model.trainLen);
    const pred = predictGbdtRow(model, x);
    buf.push(pred);
    out.push(pred);
  }
  return out;
}

// -----------------------------------------------------------------------------
// 6. Random Forest Regressor (24 Deterministic Bagged Subsampled CART Trees)
// -----------------------------------------------------------------------------

export interface RandomForestModel {
  trees: CartNode[];
  fallback: number;
  seasonLen: number;
  trainLen: number;
  maxY: number;
}

export function fitRandomForest(vals: number[], promoFlags: number[], seasonLen: number): RandomForestModel {
  const { X, y } = buildMlDataset(vals, promoFlags, seasonLen);
  const n = y.length;
  const p = ML_FEATURES.length;
  const fallback = n > 0 ? y.reduce((s, v) => s + v, 0) / n : vals[vals.length - 1] ?? 0;
  const trees: CartNode[] = [];
  const rand = mulberry32(42071 + vals.length * 13);

  if (n >= 4) {
    const nTrees = 24;
    const mTry = Math.max(3, Math.round(Math.sqrt(p)));
    const featAll = Array.from({ length: p }, (_, i) => i);

    for (let t = 0; t < nTrees; t++) {
      // Bootstrap sample indices
      const sample: number[] = [];
      for (let i = 0; i < n; i++) {
        sample.push(Math.floor(rand() * n));
      }
      // Random feature subset without replacement
      const pool = [...featAll];
      const subset: number[] = [];
      for (let k = 0; k < mTry && pool.length > 0; k++) {
        const pick = Math.floor(rand() * pool.length);
        subset.push(pool.splice(pick, 1)[0]);
      }
      // Random Forest fits raw target values (not residuals), so l2Lambda must be 0 to avoid shrinkage toward zero (ED-12).
      trees.push(buildCartTree(X, y, sample, 0, 4, 0, 2, subset, null));
    }
  }

  return {
    trees,
    fallback,
    seasonLen,
    trainLen: vals.length,
    maxY: Math.max(...vals, 1) * 2.2,
  };
}

export function forecastRfRecursive(
  model: RandomForestModel,
  history: number[],
  steps: number,
  futurePromos: number[] = [],
): number[] {
  const buf = [...history];
  const out: number[] = [];
  for (let h = 0; h < steps; h++) {
    const tIdx = history.length + h;
    const x = buildLagFeatureRow(buf, tIdx, futurePromos[h] ?? 0, model.seasonLen, model.trainLen);
    let pred = model.fallback;
    if (model.trees.length > 0) {
      let sum = 0;
      for (const tree of model.trees) sum += predictTree(tree, x);
      pred = sum / model.trees.length;
    }
    pred = Math.min(model.maxY, Math.max(0, pred));
    buf.push(pred);
    out.push(pred);
  }
  return out;
}

// -----------------------------------------------------------------------------
// 7. Ridge Lag Autoregressive ML (Standardized L2 Feature Regression)
// -----------------------------------------------------------------------------

export interface RidgeLagMlModel {
  means: number[];
  stds: number[];
  beta: number[]; // intercept + standardized weights
  seasonLen: number;
  trainLen: number;
  maxY: number;
}

export function fitRidgeLagMl(vals: number[], promoFlags: number[], seasonLen: number): RidgeLagMlModel {
  const { X, y } = buildMlDataset(vals, promoFlags, seasonLen);
  const n = y.length;
  const p = ML_FEATURES.length;
  const fallback = n > 0 ? y.reduce((s, v) => s + v, 0) / n : vals[vals.length - 1] ?? 0;

  if (n < 4) {
    return {
      means: new Array(p).fill(0),
      stds: new Array(p).fill(1),
      beta: [fallback, ...new Array(p).fill(0)],
      seasonLen,
      trainLen: vals.length,
      maxY: Math.max(...vals, 1) * 2.2,
    };
  }

  const means = new Array(p).fill(0);
  const stds = new Array(p).fill(1);
  for (let j = 0; j < p; j++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += X[i][j];
    means[j] = sum / n;
    let v = 0;
    for (let i = 0; i < n; i++) v += (X[i][j] - means[j]) ** 2;
    const sd = Math.sqrt(v / n);
    stds[j] = sd > 1e-6 ? sd : 1;
  }

  const d = p + 1;
  const XtX: number[][] = Array.from({ length: d }, () => new Array(d).fill(0));
  const Xty: number[] = new Array(d).fill(0);
  for (let i = 0; i < n; i++) {
    const z = [1, ...X[i].map((v, j) => (v - means[j]) / stds[j])];
    for (let a = 0; a < d; a++) {
      Xty[a] += z[a] * y[i];
      for (let b = 0; b < d; b++) XtX[a][b] += z[a] * z[b];
    }
  }
  // L2 regularization tuned for small/medium business time series
  const ridgeLambda = Math.max(2.0, n * 0.15);
  for (let a = 1; a < d; a++) XtX[a][a] += ridgeLambda;

  const beta = solveLinear(XtX, Xty);
  return { means, stds, beta, seasonLen, trainLen: vals.length, maxY: Math.max(...vals, 1) * 2.2 };
}

export function forecastRidgeLagRecursive(
  model: RidgeLagMlModel,
  history: number[],
  steps: number,
  futurePromos: number[] = [],
): number[] {
  const buf = [...history];
  const out: number[] = [];
  for (let h = 0; h < steps; h++) {
    const tIdx = history.length + h;
    const raw = buildLagFeatureRow(buf, tIdx, futurePromos[h] ?? 0, model.seasonLen, model.trainLen);
    let pred = model.beta[0];
    for (let j = 0; j < raw.length; j++) {
      pred += model.beta[j + 1] * ((raw[j] - model.means[j]) / model.stds[j]);
    }
    pred = Math.min(model.maxY, Math.max(0, pred));
    buf.push(pred);
    out.push(pred);
  }
  return out;
}

// -----------------------------------------------------------------------------
// 8. Dynamic CV-Stacked Meta-Ensemble (Non-Negative Simplex Projected Gradient)
// -----------------------------------------------------------------------------

export function fitStackedMetaWeights(
  backtestMatrix: number[][], // [modelIdx][holdoutIdx]
  actuals: number[],
): number[] {
  const k = backtestMatrix.length;
  const m = actuals.length;
  if (k === 0) return [];
  if (k === 1 || m === 0) return new Array(k).fill(1 / k);

  // Initialize uniform weights on simplex
  let w = new Array(k).fill(1 / k);

  // Trace of P'P / m upper-bounds the largest eigenvalue across correlated models (prevents overshoot vs maxNorm).
  let trace = 0;
  for (let i = 0; i < k; i++) {
    let s = 0;
    for (let t = 0; t < m; t++) s += backtestMatrix[i][t] ** 2;
    trace += s / m;
  }
  const ridge = 1e-3 * (trace / k);
  const lipschitz = 2 * Math.max(1e-12, trace + ridge);
  const lr = 1 / lipschitz;

  // Projected gradient descent onto simplex (w_i >= 0, sum w_i = 1) with slight L2 shrinkage toward uniform (ED-34).
  const projectSimplex = (v: number[]): number[] => {
    const u = [...v].sort((a, b) => b - a);
    let cssv = 0;
    let rho = -1;
    for (let i = 0; i < u.length; i++) {
      cssv += u[i];
      const t = (cssv - 1) / (i + 1);
      if (u[i] - t > 0) rho = i;
    }
    const theta = (u.slice(0, rho + 1).reduce((s, x) => s + x, 0) - 1) / (rho + 1);
    return v.map((x) => Math.max(0, x - theta));
  };

  const target = 1 / k;
  for (let iter = 0; iter < 60; iter++) {
    const grad = new Array(k).fill(0);
    for (let t = 0; t < m; t++) {
      let pred = 0;
      for (let i = 0; i < k; i++) pred += w[i] * backtestMatrix[i][t];
      const err = pred - actuals[t];
      for (let i = 0; i < k; i++) grad[i] += (2 / m) * err * backtestMatrix[i][t];
    }
    const next = w.map((wi, i) => wi - lr * (grad[i] + 2 * ridge * (wi - target)));
    w = projectSimplex(next);
  }
  return w;
}
