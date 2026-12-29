// Pure, unit-tested Demand History Data Quality Audit, Missing-Value Imputation & Outlier Cleaning Engine.
import type { Dataset } from "../api/types";

export type ImputeMethod = "linear" | "median" | "locf" | "zero";

export interface CleaningOptions {
  fillMissing: boolean;
  imputeMethod: ImputeMethod;
  imputeZeros: boolean;
  fixNegatives: boolean;
  mergeDuplicates: boolean;
  capOutliers: boolean;
  imputeStockouts: boolean;
}

/** On by default is only what a planner would call a mistake. A day with no sales row is usually a day without sales, and
 *  a peak is usually a real order: filling or cutting those is a choice. */
export const DEFAULT_CLEANING_OPTIONS: CleaningOptions = {
  fillMissing: false,
  imputeMethod: "linear",
  imputeZeros: false,
  fixNegatives: true,
  mergeDuplicates: true,
  capOutliers: false,
  imputeStockouts: true,
};

export interface HistoryAuditIssue {
  seriesKey: string;
  location: string;
  product: string;
  date: string;
  kind: "missing" | "duplicate" | "negative" | "zero" | "stockout" | "outlier";
  value: number | null;
  detail: string;
}

export interface HistoryQualityReport {
  totalRows: number;
  seriesCount: number;
  cadence: "day" | "week" | "month";
  missingCount: number;
  duplicateCount: number;
  negativeCount: number;
  zeroCount: number;
  stockoutCount: number;
  outlierCount: number;
  issueCount: number;
  healthFormula: string;
  healthScore: number; // 0..100, exact unweighted ratio documented in healthFormula
  issues: HistoryAuditIssue[];
}

export interface CleaningChange {
  seriesKey: string;
  location: string;
  product: string;
  date: string;
  kind: "missing" | "duplicate" | "negative" | "zero" | "stockout" | "outlier";
  before: number | null;
  after: number;
  reason: string;
}

export interface CleaningPreview {
  changes: CleaningChange[];
  cleanedHistory: NonNullable<Dataset["history"]>;
  summary: {
    filledMissing: number;
    mergedDuplicates: number;
    fixedNegatives: number;
    imputedZeros: number;
    imputedStockouts: number;
    cappedOutliers: number;
  };
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, Math.min(d || 1, 28)));
  return dt.toISOString().slice(0, 10);
}

function diffDays(a: string, b: string): number {
  const ta = Date.parse(`${a.slice(0, 10)}T00:00:00Z`);
  const tb = Date.parse(`${b.slice(0, 10)}T00:00:00Z`);
  return Math.round((tb - ta) / 86_400_000);
}

function medianOf(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function detectCadence(ds: Dataset, allDatesBySeries: string[][]): "day" | "week" | "month" {
  const diffs: number[] = [];
  for (const dates of allDatesBySeries) {
    const uniq = [...new Set(dates)].sort();
    for (let i = 1; i < uniq.length; i++) {
      const d = diffDays(uniq[i - 1], uniq[i]);
      if (d > 0) diffs.push(d);
    }
  }
  if (diffs.length > 0) {
    const med = medianOf(diffs);
    if (med >= 25) return "month";
    if (med >= 5) return "week";
    return "day";
  }
  return ds.forecasting?.period === "month" ? "month" : "week";
}

function expectedDatesBetween(first: string, last: string, cadence: "day" | "week" | "month"): string[] {
  const out: string[] = [];
  let cur = first;
  let guard = 0;
  while (cur <= last && guard < 600) {
    out.push(cur);
    cur = cadence === "month" ? addMonths(cur, 1) : cadence === "week" ? addDays(cur, 7) : addDays(cur, 1);
    guard += 1;
  }
  return out;
}

function computeRobustBounds(values: number[]): { median: number; upper: number; lower: number } {
  if (values.length < 4) {
    const med = medianOf(values);
    return { median: med, upper: Infinity, lower: 0 };
  }
  const med = medianOf(values);
  const absDevs = values.map((v) => Math.abs(v - med));
  const mad = medianOf(absDevs);
  if (mad > 1e-6) {
    const sigma = 1.4826 * mad;
    return {
      median: med,
      upper: med + 3.5 * sigma,
      lower: Math.max(0, med - 3.5 * sigma),
    };
  }
  // Fallback to IQR when >50% of values are identical
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = sorted[Math.floor(sorted.length * 0.25)];
  const q3 = sorted[Math.floor(sorted.length * 0.75)];
  const iqr = Math.max(q3 - q1, med * 0.25, 1);
  return {
    median: med,
    upper: q3 + 2.5 * iqr,
    lower: Math.max(0, q1 - 2.5 * iqr),
  };
}

function imputeValue(
  method: ImputeMethod,
  idx: number,
  vals: (number | null)[],
  fallbackMedian: number,
): number {
  if (method === "zero") return 0;

  // Find nearest valid left and right neighbors
  let leftIdx = -1;
  for (let i = idx - 1; i >= 0; i--) {
    if (vals[i] !== null) { leftIdx = i; break; }
  }
  let rightIdx = -1;
  for (let i = idx + 1; i < vals.length; i++) {
    if (vals[i] !== null) { rightIdx = i; break; }
  }

  if (method === "locf") {
    if (leftIdx >= 0) return Math.round(vals[leftIdx]!);
    if (rightIdx >= 0) return Math.round(vals[rightIdx]!);
    return Math.round(fallbackMedian);
  }

  if (method === "median") {
    const window: number[] = [];
    for (let i = Math.max(0, idx - 3); i <= Math.min(vals.length - 1, idx + 3); i++) {
      if (i !== idx && vals[i] !== null) window.push(vals[i]!);
    }
    return Math.round(window.length > 0 ? medianOf(window) : fallbackMedian);
  }

  // Linear interpolation
  if (leftIdx >= 0 && rightIdx >= 0) {
    const frac = (idx - leftIdx) / (rightIdx - leftIdx);
    return Math.round(vals[leftIdx]! + (vals[rightIdx]! - vals[leftIdx]!) * frac);
  }
  if (leftIdx >= 0) return Math.round(vals[leftIdx]!);
  if (rightIdx >= 0) return Math.round(vals[rightIdx]!);
  return Math.round(fallbackMedian);
}

/**
 * Scan `ds.history` across every (location, product) series for missing calendar periods,
 * duplicate dates, negative or zero quantities, stockout-flagged dips, and MAD outliers.
 */
export function auditHistoryQuality(ds: Dataset): HistoryQualityReport {
  const rows = ds.history ?? [];
  const bySeries = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.location}|${r.product}`;
    const arr = bySeries.get(k);
    if (arr) arr.push(r);
    else bySeries.set(k, [r]);
  }

  const cadence = detectCadence(ds, [...bySeries.values()].map((list) => list.map((r) => r.date)));
  const issues: HistoryAuditIssue[] = [];
  let missingCount = 0;
  let duplicateCount = 0;
  let negativeCount = 0;
  let zeroCount = 0;
  let stockoutCount = 0;
  let outlierCount = 0;

  for (const [seriesKey, list] of bySeries.entries()) {
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
    const loc = sorted[0].location;
    const prod = sorted[0].product;

    // 1. Duplicates
    const countByDate = new Map<string, number>();
    for (const r of sorted) {
      countByDate.set(r.date, (countByDate.get(r.date) ?? 0) + 1);
    }
    for (const [dt, cnt] of countByDate.entries()) {
      if (cnt > 1) {
        duplicateCount += cnt - 1;
        issues.push({
          seriesKey,
          location: loc,
          product: prod,
          date: dt,
          kind: "duplicate",
          value: cnt,
          detail: `${cnt} duplicate rows on ${dt}`,
        });
      }
    }

    // 2. Missing calendar periods between first and last observed date
    const uniqDates = [...countByDate.keys()].sort();
    if (uniqDates.length >= 2) {
      const expected = expectedDatesBetween(uniqDates[0], uniqDates[uniqDates.length - 1], cadence);
      const present = new Set(uniqDates);
      for (const dt of expected) {
        // For monthly/weekly slight day offsets (e.g., 1-2 day drift), only flag if no observation within tolerance
        const tol = cadence === "month" ? 8 : cadence === "week" ? 2 : 0;
        const near = present.has(dt) || uniqDates.some((u) => Math.abs(diffDays(dt, u)) <= tol);
        if (!near) {
          missingCount += 1;
          issues.push({
            seriesKey,
            location: loc,
            product: prod,
            date: dt,
            kind: "missing",
            value: null,
            detail: `Missing ${cadence}ly sales period (${dt})`,
          });
        }
      }
    }

    // 3. Negatives, Zeros, Stockouts, Outliers
    const positiveVals = sorted.filter((r) => r.qty > 0 && !r.stockout).map((r) => r.qty);
    const bounds = computeRobustBounds(positiveVals);

    for (const r of sorted) {
      if (r.qty < 0) {
        negativeCount += 1;
        issues.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "negative",
          value: r.qty,
          detail: `Negative sales quantity (${r.qty})`,
        });
      } else if (r.qty === 0) {
        zeroCount += 1;
        issues.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "zero",
          value: 0,
          detail: "Zero sales period",
        });
      }
      if (r.stockout || (r.lost_qty ?? 0) > 0) {
        stockoutCount += 1;
        issues.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "stockout",
          value: r.qty,
          detail: r.lost_qty ? `Stockout with ${r.lost_qty} lost sales` : "Stockout-suppressed demand",
        });
      } else if (r.qty > bounds.upper && positiveVals.length >= 4) {
        outlierCount += 1;
        issues.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "outlier",
          value: r.qty,
          detail: `Spike ${Math.round(r.qty)} exceeds robust bound ${Math.round(bounds.upper)}`,
        });
      }
    }
  }

  const issueCount = missingCount + duplicateCount + negativeCount + stockoutCount + outlierCount;
  const denom = Math.max(1, rows.length + missingCount);
  const healthFormula = "100 × (1 − min(1, (missing + duplicate + negative + stockout + outlier) / (rows + missing)))";
  const healthScore = rows.length === 0 ? 0 : Math.max(0, Math.min(100, Math.round((1 - Math.min(1, issueCount / denom)) * 100)));

  return {
    totalRows: rows.length,
    seriesCount: bySeries.size,
    cadence,
    missingCount,
    duplicateCount,
    negativeCount,
    zeroCount,
    stockoutCount,
    outlierCount,
    issueCount,
    healthFormula,
    healthScore,
    issues,
  };
}

/**
 * Compute an exact, undoable cleaning preview applying selected substitutions to `ds.history`.
 */
export function previewHistoryCleaning(ds: Dataset, options: CleaningOptions): CleaningPreview {
  const rows = ds.history ?? [];
  const bySeries = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.location}|${r.product}`;
    const arr = bySeries.get(k);
    if (arr) arr.push(r);
    else bySeries.set(k, [r]);
  }

  const cadence = detectCadence(ds, [...bySeries.values()].map((list) => list.map((r) => r.date)));
  const changes: CleaningChange[] = [];
  const cleanedHistory: NonNullable<Dataset["history"]> = [];
  const summary = {
    filledMissing: 0,
    mergedDuplicates: 0,
    fixedNegatives: 0,
    imputedZeros: 0,
    imputedStockouts: 0,
    cappedOutliers: 0,
  };

  for (const [seriesKey, list] of bySeries.entries()) {
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
    const loc = sorted[0].location;
    const prod = sorted[0].product;

    // Step 1: Merge duplicates if enabled
    type Row = NonNullable<Dataset["history"]>[number];
    let working: Row[];
    if (options.mergeDuplicates) {
      const byDate = new Map<string, Row[]>();
      for (const r of sorted) {
        const arr = byDate.get(r.date);
        if (arr) arr.push(r);
        else byDate.set(r.date, [r]);
      }
      working = [];
      for (const [dt, grp] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (grp.length === 1) {
          working.push({ ...grp[0] });
        } else {
          const sumQty = grp.reduce((s, r) => s + r.qty, 0);
          const merged: Row = {
            ...grp[0],
            qty: Math.round(sumQty * 100) / 100,
            stockout: grp.some((r) => r.stockout),
            lost_qty: grp.reduce((s, r) => s + (r.lost_qty ?? 0), 0),
          };
          working.push(merged);
          summary.mergedDuplicates += grp.length - 1;
          changes.push({
            seriesKey,
            location: loc,
            product: prod,
            date: dt,
            kind: "duplicate",
            before: grp[0].qty,
            after: merged.qty,
            reason: `Merged ${grp.length} duplicate rows on ${dt}`,
          });
        }
      }
    } else {
      working = sorted.map((r) => ({ ...r }));
    }

    // Step 2: Insert missing period placeholders so neighbor-based imputation sees full timeline
    const timeline: { row: Row; isMissing: boolean }[] = working.map((r) => ({ row: r, isMissing: false }));
    if (options.fillMissing && working.length >= 2) {
      const uniqDates = [...new Set(working.map((r) => r.date))].sort();
      const expected = expectedDatesBetween(uniqDates[0], uniqDates[uniqDates.length - 1], cadence);
      const tol = cadence === "month" ? 8 : cadence === "week" ? 2 : 0;
      for (const dt of expected) {
        const near = uniqDates.some((u) => Math.abs(diffDays(dt, u)) <= tol);
        if (!near) {
          timeline.push({
            row: { location: loc, product: prod, date: dt, qty: 0, promo: false, stockout: false, lost_qty: 0, from_journal: false },
            isMissing: true,
          });
        }
      }
      timeline.sort((a, b) => a.row.date.localeCompare(b.row.date));
    }

    // Compute clean reference values for imputation and robust outlier bounds
    const cleanRefVals = timeline
      .filter((t) => !t.isMissing && t.row.qty > 0 && !t.row.stockout)
      .map((t) => t.row.qty);
    const bounds = computeRobustBounds(cleanRefVals);

    // Build array where values needing substitution (including outliers) are null so spikes/anomalies never contaminate neighbor imputation
    const refSeries: (number | null)[] = timeline.map((t) => {
      if (t.isMissing) return null;
      if (options.fixNegatives && t.row.qty < 0) return null;
      if (options.imputeZeros && t.row.qty === 0) return null;
      if (options.imputeStockouts && t.row.stockout) return null;
      if (options.capOutliers && cleanRefVals.length >= 4 && t.row.qty > bounds.upper) return null;
      return t.row.qty;
    });

    for (let i = 0; i < timeline.length; i++) {
      const entry = timeline[i];
      const r = entry.row;

      if (entry.isMissing) {
        const val = imputeValue(options.imputeMethod, i, refSeries, bounds.median);
        r.qty = val;
        summary.filledMissing += 1;
        changes.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "missing",
          before: null,
          after: val,
          reason: `Filled missing ${cadence}ly period via ${options.imputeMethod}`,
        });
      } else if (options.fixNegatives && r.qty < 0) {
        const before = r.qty;
        const val = imputeValue(options.imputeMethod, i, refSeries, bounds.median);
        r.qty = val;
        summary.fixedNegatives += 1;
        changes.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "negative",
          before,
          after: val,
          reason: `Replaced negative qty via ${options.imputeMethod}`,
        });
      } else if (options.imputeZeros && r.qty === 0) {
        const val = imputeValue(options.imputeMethod, i, refSeries, bounds.median);
        if (val > 0) {
          r.qty = val;
          summary.imputedZeros += 1;
          changes.push({
            seriesKey,
            location: loc,
            product: prod,
            date: r.date,
            kind: "zero",
            before: 0,
            after: val,
            reason: `Imputed zero sales via ${options.imputeMethod}`,
          });
        }
      } else if (options.imputeStockouts && (r.stockout || (r.lost_qty ?? 0) > 0)) {
        const before = r.qty;
        const val =
          (r.lost_qty ?? 0) > 0
            ? Math.round(before + (r.lost_qty ?? 0))
            : Math.max(before, imputeValue(options.imputeMethod, i, refSeries, bounds.median));
        r.qty = val;
        r.stockout = false;
        r.lost_qty = 0;
        summary.imputedStockouts += 1;
        changes.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "stockout",
          before,
          after: val,
          reason: before < val ? "Restored stockout-suppressed demand" : "Cleared stockout flag",
        });
      } else if (options.capOutliers && cleanRefVals.length >= 4 && r.qty > bounds.upper) {
        const before = r.qty;
        const withoutOutliers = refSeries.map((v) => (v !== null && v > bounds.upper ? null : v));
        const capped = imputeValue(options.imputeMethod === "zero" ? "median" : options.imputeMethod, i, withoutOutliers, bounds.median);
        r.qty = capped;
        summary.cappedOutliers += 1;
        changes.push({
          seriesKey,
          location: loc,
          product: prod,
          date: r.date,
          kind: "outlier",
          before,
          after: capped,
          reason: `Corrected spike (> 3.5σ MAD bound ${Math.round(bounds.upper)}) to baseline ${capped}`,
        });
      }

      cleanedHistory.push(r);
    }
  }

  cleanedHistory.sort(
    (a, b) => a.location.localeCompare(b.location) || a.product.localeCompare(b.product) || a.date.localeCompare(b.date),
  );

  return { changes, cleanedHistory, summary };
}

/** Mutates `ds.history` in place inside `store.update((d) => applyHistoryCleaning(d, preview))`. */
export function applyHistoryCleaning(ds: Dataset, preview: CleaningPreview): void {
  ds.history = preview.cleanedHistory.map((r) => ({ ...r }));
}
