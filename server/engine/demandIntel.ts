/**
 * Phase 3 — Next-Gen Demand Intelligence Engine:
 *   3.1 Short-Term Demand Sensing (exponential decay blending of open customer orders + recent velocity)
 *   3.3 N-Level Hierarchical Forecasting with Exact WLS-MinT Optimal Reconciliation
 *       ỹ = S (S' W⁻¹ S)⁻¹ S' W⁻¹ ŷ across arbitrary N levels (Total → Region → Channel → Location → Family → SKU)
 */
import { addDays } from "./core.ts";
import { forecastTotal, runForecast } from "./forecast.ts";
import type { Dataset, ForecastSeries } from "../types.ts";

// ---------------------------------------------------------------------------
// Shared linear algebra helper (Gaussian elimination with partial pivoting)
// ---------------------------------------------------------------------------
function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  if (n === 0) return [];
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let best = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > best) {
        best = v;
        pivot = r;
      }
    }
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    if (Math.abs(diag) < 1e-12) continue;
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / diag;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    const diag = M[r][r];
    if (Math.abs(diag) < 1e-12) continue;
    let sum = M[r][n];
    for (let c = r + 1; c < n; c++) sum -= M[r][c] * x[c];
    x[r] = sum / diag;
  }
  return x;
}

// ---------------------------------------------------------------------------
// 3.1 Short-Term Demand Sensing
// ---------------------------------------------------------------------------
export interface DemandSensingConfig {
  horizon_weeks?: number; // 2..6 (default 4)
  alpha?: number;         // 0.1..0.95 initial week-1 sensing weight (default 0.65)
  decay?: number;         // 0.1..1.2 exponential decay rate lambda (default 0.45)
}

export interface SensedBucket {
  week_index: number;
  start_date: string;
  weight: number;
  baseline_qty: number;
  open_orders_qty: number;
  sensed_qty: number;
  delta_qty: number;
  delta_pct: number;
}

export interface SensedSeriesRow {
  location: string;
  product: string;
  baseline_horizon_qty: number;
  sensed_horizon_qty: number;
  open_orders_qty: number;
  recent_velocity_ratio: number;
  delta_qty: number;
  delta_pct: number;
  signal: "surge" | "softening" | "on_track";
  buckets: SensedBucket[];
}

export interface DemandSensingResult {
  ok: boolean;
  horizon_weeks: number;
  alpha: number;
  decay: number;
  elapsed_ms: number;
  decay_weights: { week: number; weight: number }[];
  totals: {
    baseline_qty: number;
    sensed_qty: number;
    open_orders_qty: number;
    delta_qty: number;
    delta_pct: number;
    surging_series: number;
    softening_series: number;
  };
  weekly_totals: SensedBucket[];
  series: SensedSeriesRow[];
  overrides_payload: { location: string; product: string; date: string; qty: number; note: string }[];
}

export function runDemandSensing(ds: Dataset, cfg?: DemandSensingConfig): DemandSensingResult {
  const t0 = performance.now();
  const horizonWeeks = Math.max(2, Math.min(8, Math.round(cfg?.horizon_weeks ?? 4)));
  const alpha = Math.max(0.05, Math.min(0.95, cfg?.alpha ?? 0.65));
  const decay = Math.max(0.05, Math.min(1.5, cfg?.decay ?? 0.45));
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);

  const fc = runForecast(ds);
  const decayWeights = Array.from({ length: horizonWeeks }, (_, i) => ({
    week: i + 1,
    weight: Math.round(alpha * Math.exp(-decay * i) * 1000) / 1000,
  }));

  // Index open customer sales orders by (location|product|weekIdx)
  const openOrdersByKey = new Map<string, number[]>();
  for (const d of ds.demand ?? []) {
    if (d.kind !== "sales_order") continue;
    const diffMs = Date.parse(`${d.date.slice(0, 10)}T00:00:00Z`) - Date.parse(`${start.slice(0, 10)}T00:00:00Z`);
    const dayOff = Math.floor(diffMs / 86_400_000);
    if (dayOff < 0 || dayOff >= horizonWeeks * 7) continue;
    const wIdx = Math.floor(dayOff / 7);
    const key = `${d.location}|${d.product}`;
    const arr = openOrdersByKey.get(key) ?? new Array<number>(horizonWeeks).fill(0);
    arr[wIdx] += Math.max(0, d.qty ?? 0);
    openOrdersByKey.set(key, arr);
  }

  const seriesRows: SensedSeriesRow[] = [];
  const overridesPayload: DemandSensingResult["overrides_payload"] = [];
  const weeklyTotals: SensedBucket[] = Array.from({ length: horizonWeeks }, (_, i) => ({
    week_index: i + 1,
    start_date: addDays(start, i * 7),
    weight: decayWeights[i].weight,
    baseline_qty: 0,
    open_orders_qty: 0,
    sensed_qty: 0,
    delta_qty: 0,
    delta_pct: 0,
  }));

  // Build sensing rows from forecast series (or directly from open demand if no forecast series)
  const fcSeries = fc.ok && fc.series.length > 0 ? fc.series : [];
  for (const s of fcSeries) {
    const key = `${s.location}|${s.product}`;
    const openArr = openOrdersByKey.get(key) ?? new Array<number>(horizonWeeks).fill(0);
    const hist = s.history;

    // Recent velocity: the last 3 periods against those before
    let velocityRatio = 1.0;
    if (hist.length >= 6) {
      const recent = hist.slice(-3).reduce((a, b) => a + b.raw, 0) / 3;
      const prior = hist.slice(0, -3).reduce((a, b) => a + b.raw, 0) / Math.max(1, hist.length - 3);
      if (prior > 1e-6) {
        velocityRatio = Math.max(0.65, Math.min(1.55, recent / prior));
      }
    }

    const futurePts = (s.forecast ?? []).slice(0, horizonWeeks);
    const buckets: SensedBucket[] = [];
    let sumBase = 0;
    let sumSensed = 0;
    let sumOpen = 0;

    for (let i = 0; i < horizonWeeks; i++) {
      const w = decayWeights[i].weight;
      const pt = futurePts[i];
      const weekDate = pt?.start ?? addDays(start, i * 7);
      const baseQty = Math.max(0, pt?.final ?? pt?.statistical ?? 0);
      const openQty = openArr[i] ?? 0;

      // Order-book signal: in weeks 1-2, open orders reflect real booking pace; combine with recent velocity
      const expectedBookShare = i === 0 ? 0.72 : i === 1 ? 0.48 : i === 2 ? 0.28 : 0.15;
      const impliedFromOrders = openQty > 0 ? Math.min(baseQty * 1.8, openQty / expectedBookShare) : baseQty * velocityRatio;
      const signalTarget = openQty > 0 ? 0.55 * impliedFromOrders + 0.45 * (baseQty * velocityRatio) : baseQty * velocityRatio;

      // Exponentially decayed blend, floored by firm open customer orders!
      const rawSensed = (1 - w) * baseQty + w * signalTarget;
      const sensedQty = Math.round(Math.max(openQty, rawSensed) * 10) / 10;
      const deltaQty = Math.round((sensedQty - baseQty) * 10) / 10;
      const deltaPct = baseQty > 1e-6 ? Math.round((deltaQty / baseQty) * 1000) / 10 : 0;

      buckets.push({
        week_index: i + 1,
        start_date: weekDate,
        weight: w,
        baseline_qty: Math.round(baseQty * 10) / 10,
        open_orders_qty: Math.round(openQty * 10) / 10,
        sensed_qty: sensedQty,
        delta_qty: deltaQty,
        delta_pct: deltaPct,
      });

      sumBase += baseQty;
      sumSensed += sensedQty;
      sumOpen += openQty;

      weeklyTotals[i].baseline_qty += baseQty;
      weeklyTotals[i].open_orders_qty += openQty;
      weeklyTotals[i].sensed_qty += sensedQty;

      if (Math.abs(deltaQty) >= 1) {
        overridesPayload.push({
          location: s.location,
          product: s.product,
          date: weekDate,
          qty: Math.round(sensedQty),
          note: `Demand Sensing W${i + 1} (α=${alpha}, λ=${decay})`,
        });
      }
    }

    const dQty = Math.round((sumSensed - sumBase) * 10) / 10;
    const dPct = sumBase > 1e-6 ? Math.round((dQty / sumBase) * 1000) / 10 : 0;
    const signal: SensedSeriesRow["signal"] = dPct >= 5 ? "surge" : dPct <= -5 ? "softening" : "on_track";

    seriesRows.push({
      location: s.location,
      product: s.product,
      baseline_horizon_qty: Math.round(sumBase * 10) / 10,
      sensed_horizon_qty: Math.round(sumSensed * 10) / 10,
      open_orders_qty: Math.round(sumOpen * 10) / 10,
      recent_velocity_ratio: Math.round(velocityRatio * 100) / 100,
      delta_qty: dQty,
      delta_pct: dPct,
      signal,
      buckets,
    });
  }

  for (const wt of weeklyTotals) {
    wt.baseline_qty = Math.round(wt.baseline_qty * 10) / 10;
    wt.open_orders_qty = Math.round(wt.open_orders_qty * 10) / 10;
    wt.sensed_qty = Math.round(wt.sensed_qty * 10) / 10;
    wt.delta_qty = Math.round((wt.sensed_qty - wt.baseline_qty) * 10) / 10;
    wt.delta_pct = wt.baseline_qty > 1e-6 ? Math.round((wt.delta_qty / wt.baseline_qty) * 1000) / 10 : 0;
  }

  const totalBase = Math.round(weeklyTotals.reduce((a, b) => a + b.baseline_qty, 0));
  const totalSensed = Math.round(weeklyTotals.reduce((a, b) => a + b.sensed_qty, 0));
  const totalOpen = Math.round(weeklyTotals.reduce((a, b) => a + b.open_orders_qty, 0));
  const totalDelta = totalSensed - totalBase;
  const totalDeltaPct = totalBase > 0 ? Math.round((totalDelta / totalBase) * 1000) / 10 : 0;

  seriesRows.sort((a, b) => Math.abs(b.delta_qty) - Math.abs(a.delta_qty));

  return {
    ok: true,
    horizon_weeks: horizonWeeks,
    alpha,
    decay,
    elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
    decay_weights: decayWeights,
    totals: {
      baseline_qty: totalBase,
      sensed_qty: totalSensed,
      open_orders_qty: totalOpen,
      delta_qty: totalDelta,
      delta_pct: totalDeltaPct,
      surging_series: seriesRows.filter((r) => r.signal === "surge").length,
      softening_series: seriesRows.filter((r) => r.signal === "softening").length,
    },
    weekly_totals: weeklyTotals,
    series: seriesRows,
    overrides_payload: overridesPayload,
  };
}

// ---------------------------------------------------------------------------
// 3.3 N-Level Hierarchical Forecasting with Exact WLS-MinT Reconciliation
// ---------------------------------------------------------------------------
export type HierarchyLevelKey = "total" | "region" | "channel" | "location" | "family" | "sku";

export interface HierarchyConfig {
  levels?: HierarchyLevelKey[];
}

export interface HierarchyNodeRow {
  id: string;
  parent_id: string | null;
  level: HierarchyLevelKey;
  depth: number;
  label: string;
  leaf_count: number;
  base_qty: number;
  bottom_up_qty: number;
  top_down_qty: number;
  mint_qty: number;
  mint_adjustment_pct: number;
  variance_weight: number;
}

export interface HierarchicalForecastResult {
  ok: boolean;
  elapsed_ms: number;
  levels: HierarchyLevelKey[];
  node_count: number;
  leaf_count: number;
  max_coherence_error: number;
  reconciliation_shift_pct: number;
  summary: {
    base_total: number;
    bottom_up_total: number;
    mint_total: number;
  };
  nodes: HierarchyNodeRow[];
}

export function runHierarchicalForecast(
  ds: Dataset,
  cfg?: HierarchyConfig,
): HierarchicalForecastResult {
  const t0 = performance.now();
  const requested = cfg?.levels?.length
    ? cfg.levels
    : (["total", "region", "channel", "location", "family", "sku"] as HierarchyLevelKey[]);
  const levels: HierarchyLevelKey[] = requested[0] === "total" ? [...requested] : ["total", ...requested];
  if (levels[levels.length - 1] !== "sku") levels.push("sku");

  const fc = runForecast(ds);
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));

  interface LeafRec {
    key: string;
    path: string[];
    labels: string[];
    qty: number;
    sigma: number; // forecast error over the horizon, 0 when there is no backtest
    members: ForecastSeries[];
  }

  const leaves: LeafRec[] = [];
  const sourceRows: { location: string; product: string; qty: number; series: ForecastSeries | null }[] = [];

  if (fc.ok && fc.series.length > 0) {
    for (const s of fc.series) {
      sourceRows.push({ location: s.location, product: s.product, qty: s.forecast.reduce((a, p) => a + p.released_qty, 0), series: s });
    }
  } else {
    const byPair = new Map<string, number>();
    for (const d of ds.demand ?? []) {
      const k = `${d.location}|${d.product}`;
      byPair.set(k, (byPair.get(k) ?? 0) + Math.max(0, d.qty ?? 0));
    }
    for (const [k, q] of byPair.entries()) {
      const [location, product] = k.split("|");
      sourceRows.push({ location, product, qty: q, series: null });
    }
  }
  const horizonSigma = (sigmaOne: number | null) => (sigmaOne ?? 0) * Math.sqrt(Math.max(1, fc.periods.length));

  const attrVal = (lvl: HierarchyLevelKey, locId: string, prodId: string): { code: string; label: string } => {
    const loc = locById.get(locId);
    const prod = prodById.get(prodId);
    if (lvl === "total") return { code: "TOTAL", label: ds.settings?.company_name || "Total Company" };
    if (lvl === "region") {
      const reg = loc?.region?.trim() || "National";
      return { code: reg, label: reg };
    }
    if (lvl === "channel") {
      const ch = (loc?.type || "dc").toUpperCase();
      return { code: ch, label: ch === "CUSTOMER" ? "Direct / Trade" : ch === "STORE" ? "Retail Store" : ch === "DC" ? "Regional DC" : ch };
    }
    if (lvl === "location") return { code: locId, label: loc?.name || locId };
    if (lvl === "family") {
      const fam = prod?.family?.trim() || "Core Family";
      return { code: fam, label: fam };
    }
    return { code: `${locId}::${prodId}`, label: `${prod?.name || prodId} @ ${loc?.name || locId}` };
  };

  for (const r of sourceRows) {
    const path: string[] = [];
    const labels: string[] = [];
    let prefix = "";
    for (const lvl of levels) {
      const a = attrVal(lvl, r.location, r.product);
      prefix = prefix ? `${prefix}/${a.code}` : a.code;
      path.push(prefix);
      labels.push(a.label);
    }
    leaves.push({
      key: path[path.length - 1],
      path,
      labels,
      qty: r.qty,
      sigma: horizonSigma(r.series?.sigma_one_step ?? null),
      members: r.series ? [r.series] : [],
    });
  }

  // Deduplicate/aggregate leaves sharing identical hierarchy path
  const leafByKey = new Map<string, LeafRec>();
  for (const lf of leaves) {
    const prev = leafByKey.get(lf.key);
    if (prev) {
      prev.qty += lf.qty;
      prev.sigma = Math.hypot(prev.sigma, lf.sigma);
      prev.members.push(...lf.members);
    } else {
      leafByKey.set(lf.key, { ...lf });
    }
  }
  const uniqueLeaves = [...leafByKey.values()];
  const n = uniqueLeaves.length;

  if (n === 0) {
    return {
      ok: true,
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      levels,
      node_count: 0,
      leaf_count: 0,
      max_coherence_error: 0,
      reconciliation_shift_pct: 0,
      summary: { base_total: 0, bottom_up_total: 0, mint_total: 0 },
      nodes: [],
    };
  }

  // Build ordered node list across all N levels
  interface RawNode {
    id: string;
    parent_id: string | null;
    level: HierarchyLevelKey;
    depth: number;
    label: string;
    leafIndices: number[];
  }
  const nodeMap = new Map<string, RawNode>();
  uniqueLeaves.forEach((lf, leafIdx) => {
    for (let d = 0; d < levels.length; d++) {
      const id = lf.path[d];
      const parentId = d === 0 ? null : lf.path[d - 1];
      let node = nodeMap.get(id);
      if (!node) {
        node = {
          id,
          parent_id: parentId,
          level: levels[d],
          depth: d,
          label: lf.labels[d],
          leafIndices: [],
        };
        nodeMap.set(id, node);
      }
      node.leafIndices.push(leafIdx);
    }
  });

  const allNodes = [...nodeMap.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
  const m = allNodes.length;

  // A node above the series is forecast from its own summed history; a node with one series is that series.
  // W = diag(error variance of each node's forecast over the horizon).
  const bottomUpQty: number[] = new Array(m).fill(0);
  const yHat: number[] = new Array(m).fill(0);
  const invVar: number[] = new Array(m).fill(1);

  for (let i = 0; i < m; i++) {
    const nd = allNodes[i];
    const under = nd.leafIndices.map((li) => uniqueLeaves[li]);
    bottomUpQty[i] = under.reduce((s, lf) => s + lf.qty, 0);
    const members = under.flatMap((lf) => lf.members);
    const own = members.length > 1 ? forecastTotal(ds, members) : null;
    yHat[i] = own ? own.qty : bottomUpQty[i];
    const sigma = own ? horizonSigma(own.sigma) : Math.sqrt(under.reduce((s, lf) => s + lf.sigma ** 2, 0));
    invVar[i] = 1 / Math.max(1, sigma) ** 2;
  }

  // Exact WLS-MinT Normal Equations:
  //   (S' W^-1 S) b_tilde = S' W^-1 y_hat
  // where S[i][j] = 1 iff leaf j belongs to node i.
  const A: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const rhs: number[] = new Array<number>(n).fill(0);

  for (let i = 0; i < m; i++) {
    const wInv = invVar[i];
    const idxs = allNodes[i].leafIndices;
    const yi = yHat[i];
    for (let a = 0; a < idxs.length; a++) {
      const ja = idxs[a];
      rhs[ja] += wInv * yi;
      for (let b = 0; b < idxs.length; b++) {
        A[ja][idxs[b]] += wInv;
      }
    }
  }

  const bTilde = solveLinear(A, rhs).map((v) => Math.max(0, v));

  // Reconciled forecasts across EVERY node: y_tilde = S * b_tilde
  const mintQty: number[] = new Array(m).fill(0);
  for (let i = 0; i < m; i++) {
    mintQty[i] = allNodes[i].leafIndices.reduce((s, li) => s + bTilde[li], 0);
  }

  // Top-Down disaggregation from root base forecast yHat[0] using bottom-up proportions
  const rootBase = yHat[0];
  const rootBu = Math.max(1e-9, bottomUpQty[0]);
  const topDownQty: number[] = allNodes.map((_, i) => rootBase * (bottomUpQty[i] / rootBu));

  // Verify exact parent == sum(children) coherence across ALL levels!
  const childrenByParent = new Map<string, number[]>();
  allNodes.forEach((nd, i) => {
    if (nd.parent_id) {
      const list = childrenByParent.get(nd.parent_id) ?? [];
      list.push(i);
      childrenByParent.set(nd.parent_id, list);
    }
  });
  let maxCoherenceErr = 0;
  allNodes.forEach((nd, i) => {
    const kids = childrenByParent.get(nd.id);
    if (kids && kids.length > 0) {
      const childSum = kids.reduce((s, ci) => s + mintQty[ci], 0);
      maxCoherenceErr = Math.max(maxCoherenceErr, Math.abs(mintQty[i] - childSum));
    }
  });

  const rows: HierarchyNodeRow[] = allNodes.map((nd, i) => {
    const base = Math.round(yHat[i] * 100) / 100;
    const mint = Math.round(mintQty[i] * 100) / 100;
    const adjPct = base > 1e-6 ? Math.round(((mint - base) / base) * 1000) / 10 : 0;
    return {
      id: nd.id,
      parent_id: nd.parent_id,
      level: nd.level,
      depth: nd.depth,
      label: nd.label,
      leaf_count: nd.leafIndices.length,
      base_qty: base,
      bottom_up_qty: Math.round(bottomUpQty[i] * 100) / 100,
      top_down_qty: Math.round(topDownQty[i] * 100) / 100,
      mint_qty: mint,
      mint_adjustment_pct: adjPct,
      variance_weight: Math.round(invVar[i] * 1e6) / 1e6,
    };
  });

  const shiftPct =
    bottomUpQty[0] > 1e-6 ? Math.round((Math.abs(mintQty[0] - bottomUpQty[0]) / bottomUpQty[0]) * 1000) / 10 : 0;

  return {
    ok: true,
    elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
    levels,
    node_count: m,
    leaf_count: n,
    max_coherence_error: maxCoherenceErr,
    reconciliation_shift_pct: shiftPct,
    summary: {
      base_total: Math.round(yHat[0]),
      bottom_up_total: Math.round(bottomUpQty[0]),
      mint_total: Math.round(mintQty[0]),
    },
    nodes: rows,
  };
}
