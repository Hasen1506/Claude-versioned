// The forecast at every level (company, region, place, family, product) made to add up: each level is forecast on
// its own, and the levels are brought together weighted by how far each forecast usually misses (WLS-MinT).
import { forecastTotal, runForecast } from "./forecast.ts";
import { tupleKey } from "./reversals.ts";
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
// 3.3 N-Level Hierarchical Forecasting with Exact WLS-MinT Reconciliation
// ---------------------------------------------------------------------------
const PLACES: Record<string, string> = { plant: "Plants", dc: "Distribution centres", warehouse: "Warehouses", store: "Stores", customer: "Customers", supplier: "Suppliers" };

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
    const byPair = new Map<string, { location: string; product: string; qty: number }>();
    for (const d of ds.demand ?? []) {
      const k = tupleKey(d.location, d.product);
      const cur = byPair.get(k);
      if (cur) cur.qty += Math.max(0, d.qty ?? 0);
      else byPair.set(k, { location: d.location, product: d.product, qty: Math.max(0, d.qty ?? 0) });
    }
    for (const entry of byPair.values()) {
      sourceRows.push({ location: entry.location, product: entry.product, qty: entry.qty, series: null });
    }
  }
  const modelGrainOf = (s: ForecastSeries | null): "week" | "month" =>
    fc.period === "month" || (s !== null && (s.basis.startsWith("Monthly sales") || s.notes.some((nt) => nt.includes("monthly totals"))))
      ? "month"
      : "week";
  const horizonDays = ds.settings?.horizon_days ?? (fc.period === "month" ? fc.periods.length * (365.25 / 12) : fc.periods.length * 7);
  const horizonSigma = (sigmaOne: number | null, grain: "week" | "month") => {
    const count = grain === fc.period
      ? Math.max(1, fc.periods.length)
      : grain === "month"
        ? Math.max(1, horizonDays / (365.25 / 12))
        : Math.max(1, horizonDays / 7);
    return (sigmaOne ?? 0) * Math.sqrt(count);
  };

  const attrVal = (lvl: HierarchyLevelKey, locId: string, prodId: string): { code: string; label: string } => {
    const loc = locById.get(locId);
    const prod = prodById.get(prodId);
    if (lvl === "total") return { code: "TOTAL", label: ds.settings?.company_name || "Everything" };
    if (lvl === "region") return { code: loc?.region?.trim() || "-", label: loc?.region?.trim() || "No region entered" };
    if (lvl === "channel") return { code: loc?.type || "dc", label: PLACES[loc?.type ?? "dc"] ?? "Other places" };
    if (lvl === "location") return { code: locId, label: loc?.name || locId };
    if (lvl === "family") return { code: prod?.family?.trim() || "-", label: prod?.family?.trim() || "No family entered" };
    return { code: tupleKey(locId, prodId), label: `${prod?.name || prodId}, ${loc?.name || locId}` };
  };

  for (const r of sourceRows) {
    const path: string[] = [];
    const labels: string[] = [];
    const codes: string[] = [];
    for (const lvl of levels) {
      const a = attrVal(lvl, r.location, r.product);
      codes.push(a.code);
      path.push(tupleKey(...codes));
      labels.push(a.label);
    }
    leaves.push({
      key: path[path.length - 1],
      path,
      labels,
      qty: r.qty,
      sigma: horizonSigma(r.series?.sigma_one_step ?? null, modelGrainOf(r.series)),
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
    const sigma = own ? horizonSigma(own.sigma, fc.period) : Math.sqrt(under.reduce((s, lf) => s + lf.sigma ** 2, 0));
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
