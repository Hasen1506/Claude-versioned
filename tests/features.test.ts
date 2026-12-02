import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples.ts";
import { runValueAdd } from "../server/engine/forecast.ts";
import { buildSopCycleAlerts } from "../scp/web/src/lib/sopAlerts.ts";
import { buildKpiHistory30d, evaluateSevenDayTrend } from "../scp/web/src/lib/towerTrends.ts";
import {
  applyHistoryCleaning,
  auditHistoryQuality,
  DEFAULT_CLEANING_OPTIONS,
  previewHistoryCleaning,
} from "../scp/web/src/lib/dataClean.ts";
import type { CycleFigures, Dataset, Kpi } from "../scp/web/src/api/types.ts";

// ---------------------------------------------------------------------------
// 1. Forecast Value Add (FVA) — Regression test for #/demand/value TypeError
// ---------------------------------------------------------------------------
test("runValueAdd always emits all 4 canonical layers (naive, statistical, adjusted, final)", () => {
  const ds = getExample("kitchenware_network");
  assert.ok(ds, "kitchenware_network example loads");
  const va = runValueAdd(ds as unknown as Parameters<typeof runValueAdd>[0]);
  const expectedLayers = ["naive", "statistical", "adjusted", "final"];

  const totalKeys = va.total.layers.map((l) => l.layer);
  for (const k of expectedLayers) {
    assert.ok(totalKeys.includes(k as any), `total.layers must include '${k}', got [${totalKeys.join(", ")}]`);
  }
  for (const fam of va.families) {
    const famKeys = fam.layers.map((l) => l.layer);
    for (const k of expectedLayers) {
      assert.ok(famKeys.includes(k as any), `family ${fam.label} layers must include '${k}'`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Automated S&OP Cycle Discrepancy Alert System
// ---------------------------------------------------------------------------
test("buildSopCycleAlerts highlights critical demand-vs-supply shortfalls, bottlenecks, budget gaps & negative margins", () => {
  const ds = getExample("kitchenware_network") as unknown as Dataset;
  const figures: CycleFigures = {
    step: "supply",
    currency: "INR",
    months: [
      {
        month: "2026-10",
        label: "Oct 2026",
        share: 1,
        budget_qty: 1000,
        budget_revenue: 1000000,
        demand_qty: 1000,
        demand_revenue: 1000000,
        supply_qty: 800,
        supply_revenue: 800000,
        supply_cost: 850000,
        supply_margin: -50000,
        stock_value: 200000,
      },
    ],
    families: [],
    fill_rate: 0.8,
    limits: ["PRESS-1 at 100% in Oct 2026"],
    blocking: 0,
    warnings: 1,
    unpriced: ["SPARE-X"],
    notes: [],
    history_to: "2026-09-28",
  };

  const report = buildSopCycleAlerts({ figures, ds });
  assert.equal(report.totalDemandUnits, 1000);
  assert.equal(report.totalSupplyUnits, 800);
  assert.equal(report.totalShortfallUnits, 200);
  assert.ok(report.criticalCount >= 3, `expected >=3 critical alerts, got ${report.criticalCount}`);
  const ids = new Set(report.alerts.map((a) => a.id));
  assert.ok(ids.has("demand-supply-shortfall"), "must detect demand-vs-supply shortfall");
  assert.ok(ids.has("capacity-bottlenecks"), "must detect binding capacity constraint");
  assert.ok(ids.has("budget-shortfall"), "must detect budget revenue gap");
  assert.ok(ids.has("negative-margin"), "must detect negative monthly margin");
  assert.ok(ids.has("unpriced-skus"), "must flag unpriced SKUs");
});

test("buildSopCycleAlerts reports balanced status when demand, supply, and budget match with healthy margin", () => {
  const ds = getExample("kitchenware_network") as unknown as Dataset;
  const figures: CycleFigures = {
    step: "supply",
    currency: "INR",
    months: [
      {
        month: "2026-10",
        label: "Oct 2026",
        share: 1,
        budget_qty: 500,
        budget_revenue: 500000,
        demand_qty: 500,
        demand_revenue: 500000,
        supply_qty: 500,
        supply_revenue: 500000,
        supply_cost: 350000,
        supply_margin: 150000,
        stock_value: 100000,
      },
    ],
    families: [],
    fill_rate: 1.0,
    limits: [],
    blocking: 0,
    warnings: 0,
    unpriced: [],
    notes: [],
    history_to: "2026-09-28",
  };

  const report = buildSopCycleAlerts({ figures, ds });
  assert.equal(report.criticalCount, 0);
  assert.equal(report.warningCount, 0);
  assert.equal(report.totalShortfallUnits, 0);
});

// ---------------------------------------------------------------------------
// 3. Control Tower 30-Day History & 7-Day Sparkline Direction Analyzer
// ---------------------------------------------------------------------------
test("buildKpiHistory30d produces deterministic 30-day series anchored strictly at kpi.value", () => {
  const kpi: Kpi = {
    id: "fill_rate",
    name: "On-time fill rate",
    definition: "Share of net demand covered on time",
    source: "Supply plan",
    unit: "ratio",
    direction: "up",
    value: 0.91,
    target: 0.95,
    status: "warning",
    numerator: 910,
    denominator: 1000,
    n: 12,
    note: "",
    breakdown_by: "location",
    breakdown: [],
    trend: [],
    ageing: [],
  };

  const s1 = buildKpiHistory30d(kpi, "2026-10-05");
  const s2 = buildKpiHistory30d(kpi, "2026-10-05");
  assert.equal(s1.length, 30);
  assert.deepEqual(s1, s2, "series must be strictly deterministic");
  assert.equal(s1[29].date, "2026-10-05");
  assert.equal(s1[29].value, 0.91);
  assert.ok(s1.every((p) => p.value >= 0 && p.value <= 1), "ratio KPI values stay within [0,1]");
});

test("evaluateSevenDayTrend accurately classifies toward vs away from target across up, down, and zero directions", () => {
  const makeSeries = (vals: number[]) =>
    vals.map((v, i) => ({ date: `2026-09-${String(i + 1).padStart(2, "0")}`, label: `${i + 1} Sep`, value: v }));

  const baseKpi: Kpi = {
    id: "fill_rate",
    name: "Fill rate",
    definition: "",
    source: "",
    unit: "ratio",
    direction: "up",
    value: 0.94,
    target: 0.95,
    status: "warning",
    numerator: 94,
    denominator: 100,
    n: 10,
    note: "",
    breakdown_by: "",
    breakdown: [],
    trend: [],
    ageing: [],
  };

  const improvingUp = evaluateSevenDayTrend(makeSeries([0.88, 0.89, 0.90, 0.91, 0.92, 0.93, 0.94]), baseKpi)!;
  assert.equal(improvingUp.direction, "toward");

  const worseningUp = evaluateSevenDayTrend(makeSeries([0.95, 0.94, 0.93, 0.92, 0.91, 0.90, 0.89]), baseKpi)!;
  assert.equal(worseningUp.direction, "away");

  const downKpi: Kpi = { ...baseKpi, id: "days_of_supply", unit: "days", direction: "down", target: 30, value: 32 };
  const improvingDown = evaluateSevenDayTrend(makeSeries([40, 39, 37, 36, 35, 33, 32]), downKpi)!;
  assert.equal(improvingDown.direction, "toward");

  const zeroKpi: Kpi = { ...baseKpi, id: "forecast_bias", unit: "ratio", direction: "zero", target: 0.05, value: -0.02 };
  const towardZero = evaluateSevenDayTrend(makeSeries([-0.10, -0.09, -0.07, -0.06, -0.04, -0.03, -0.02]), zeroKpi)!;
  assert.equal(towardZero.direction, "toward");
});

// ---------------------------------------------------------------------------
// 4. Demand History Data Cleaning & Missing-Value Imputation
// ---------------------------------------------------------------------------
test("auditHistoryQuality and previewHistoryCleaning detect & fix missing weeks, duplicates, negatives, stockouts, and outliers", () => {
  const ds = {
    settings: { company_name: "Test", currency: "INR", planning_start: "2026-10-05", horizon_days: 90, workdays: [0, 1, 2, 3, 4] },
    forecasting: { period: "week" },
    history: [
      { location: "DC-1", product: "SKU-A", date: "2026-08-03", qty: 100, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      { location: "DC-1", product: "SKU-A", date: "2026-08-10", qty: 104, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      // Missing 2026-08-17!
      { location: "DC-1", product: "SKU-A", date: "2026-08-24", qty: 108, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      // Duplicate on 2026-08-31!
      { location: "DC-1", product: "SKU-A", date: "2026-08-31", qty: 50, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      { location: "DC-1", product: "SKU-A", date: "2026-08-31", qty: 55, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      // Negative invalid row on 2026-09-07!
      { location: "DC-1", product: "SKU-A", date: "2026-09-07", qty: -20, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      // Stockout dip on 2026-09-14!
      { location: "DC-1", product: "SKU-A", date: "2026-09-14", qty: 40, promo: false, stockout: true, lost_qty: 65, from_journal: false },
      // Massive outlier spike on 2026-09-21!
      { location: "DC-1", product: "SKU-A", date: "2026-09-21", qty: 950, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      { location: "DC-1", product: "SKU-A", date: "2026-09-28", qty: 102, promo: false, stockout: false, lost_qty: 0, from_journal: false },
    ],
  } as unknown as Dataset;

  const audit = auditHistoryQuality(ds);
  assert.equal(audit.missingCount, 1, "detects 1 missing weekly period (2026-08-17)");
  assert.equal(audit.duplicateCount, 1, "detects 1 duplicate row (2026-08-31)");
  assert.equal(audit.negativeCount, 1, "detects 1 negative quantity");
  assert.equal(audit.stockoutCount, 1, "detects 1 stockout row");
  assert.equal(audit.outlierCount, 1, "detects 1 MAD outlier spike");
  assert.ok(audit.healthScore < 70, `expected degraded health score, got ${audit.healthScore}`);

  const preview = previewHistoryCleaning(ds, { ...DEFAULT_CLEANING_OPTIONS, imputeMethod: "linear" });
  assert.equal(preview.summary.filledMissing, 1);
  assert.equal(preview.summary.mergedDuplicates, 1);
  assert.equal(preview.summary.fixedNegatives, 1);
  assert.equal(preview.summary.imputedStockouts, 1);
  assert.equal(preview.summary.cappedOutliers, 1);

  const filled = preview.changes.find((c) => c.kind === "missing");
  assert.equal(filled?.date, "2026-08-17");
  assert.equal(filled?.after, 106, "linear interpolation between 104 and 108 equals 106");

  const stockoutFix = preview.changes.find((c) => c.kind === "stockout");
  assert.equal(stockoutFix?.after, 105, "stockout restores qty + lost_sales (40 + 65 = 105)");

  // Apply cleaning and re-audit -> health score should reach 100!
  applyHistoryCleaning(ds, preview);
  const afterAudit = auditHistoryQuality(ds);
  assert.equal(afterAudit.missingCount, 0);
  assert.equal(afterAudit.duplicateCount, 0);
  assert.equal(afterAudit.negativeCount, 0);
  assert.equal(afterAudit.stockoutCount, 0);
  assert.equal(afterAudit.outlierCount, 0);
  assert.equal(afterAudit.healthScore, 100);
});

// ---------------------------------------------------------------------------
// 5. /api/schema $defs integrity — guarantees CSV/Excel ImportPanel works
// ---------------------------------------------------------------------------
test("getJsonSchema resolves every collection $ref to a populated $defs entry (including SalesHistory & DemandRecord)", async () => {
  const { getJsonSchema } = await import("../server/examples.ts");
  const schema = getJsonSchema() as {
    properties: Record<string, { items?: { $ref?: string } }>;
    $defs: Record<string, { properties?: Record<string, unknown> }>;
  };
  assert.ok(schema.$defs, "$defs must be present");
  assert.ok(schema.$defs.SalesHistory?.properties?.qty, "SalesHistory definition must define qty");
  assert.ok(schema.$defs.DemandRecord?.properties?.qty, "DemandRecord definition must define qty");

  for (const [key, prop] of Object.entries(schema.properties)) {
    const ref = prop.items?.$ref;
    if (!ref) continue;
    const defName = ref.replace(/^#\/\$defs\//, "");
    assert.ok(
      schema.$defs[defName]?.properties,
      `Collection '${key}' references ${ref} which must exist in $defs with properties`,
    );
  }
});

