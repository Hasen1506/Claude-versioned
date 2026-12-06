import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  computeCriticalRatio,
  computeSafetyStockBreakdown,
  normInv,
  STRATEGY_BEHAVIOR,
} from "../scp/web/src/lib/safetyMath";
import { DATASET_SCHEMA_DEFS } from "../server/schema_defs";
import { getExample } from "../server/examples";
import { runPlan } from "../server/engine/core";

const readFile = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

test("S4-001: Newsvendor Critical Ratio CR = Cu / (Cu + Co) computes exact optimal service level and Z-score", () => {
  const r95 = computeCriticalRatio(95, 5);
  assert.ok(r95);
  assert.ok(Math.abs(r95.criticalRatio - 0.95) < 1e-6);
  assert.ok(Math.abs(r95.zScore - 1.64485) < 0.01, `Expected z≈1.645, got ${r95.zScore}`);

  const r80 = computeCriticalRatio(80, 20);
  assert.ok(r80);
  assert.ok(Math.abs(r80.criticalRatio - 0.80) < 1e-6);
  assert.ok(Math.abs(r80.zScore - 0.8416) < 0.01, `Expected z≈0.842, got ${r80.zScore}`);

  assert.equal(computeCriticalRatio(0, 10), null);
  assert.equal(computeCriticalRatio(10, -5), null);
  assert.ok(Math.abs(normInv(0.975) - 1.96) < 0.01);
});

test("S4-002: Safety stock breakdown distinguishes demand-only, lead-time-only, and combined σ_D + σ_L formulas", () => {
  // Demand variability only (σ_L = 0)
  const demOnly = computeSafetyStockBreakdown({
    method: "service_level",
    serviceLevel: 0.95,
    demandCv: 0.25,
    leadTimeDays: 7,
    leadTimeStdDays: 0,
    reviewDays: 7,
    avgDailyDemand: 20,
  });
  assert.equal(demOnly.regime, "demand_only");
  assert.equal(demOnly.leadTimeVarianceTerm, 0);
  assert.ok(demOnly.demandVarianceTerm > 0);
  assert.ok(demOnly.units > 0);

  // Lead-time variability only (demandCv = 0, σ_L = 3 days)
  const ltOnly = computeSafetyStockBreakdown({
    method: "service_level",
    serviceLevel: 0.95,
    demandCv: 0,
    leadTimeDays: 7,
    leadTimeStdDays: 3,
    reviewDays: 7,
    avgDailyDemand: 20,
  });
  assert.equal(ltOnly.regime, "lead_time_only");
  assert.equal(ltOnly.demandVarianceTerm, 0);
  assert.ok(Math.abs(ltOnly.sigmaCombined - 60) < 1e-6, "σ = d̄ · σ_L = 20 * 3 = 60");
  assert.equal(ltOnly.units, Math.round(1.64485 * 60));

  // Both demand & lead-time variability
  const both = computeSafetyStockBreakdown({
    method: "service_level",
    serviceLevel: 0.95,
    demandCv: 0.25,
    leadTimeDays: 7,
    leadTimeStdDays: 3,
    reviewDays: 7,
    avgDailyDemand: 20,
  });
  assert.equal(both.regime, "combined");
  assert.ok(both.units > demOnly.units && both.units > ltOnly.units);

  // Static vs Dynamic flags
  const fixed = computeSafetyStockBreakdown({ method: "fixed", qty: 42, leadTimeDays: 7, avgDailyDemand: 10 });
  assert.equal(fixed.isDynamic, false);
  assert.equal(fixed.units, 42);

  const dos = computeSafetyStockBreakdown({ method: "days_of_supply", days: 5, leadTimeDays: 7, avgDailyDemand: 10 });
  assert.equal(dos.isDynamic, true);
  assert.equal(dos.units, 50);
});

test("S4-003: Backend MRP engine responds accurately to lead_time_std_days = 0 vs > 0 and demand_cv = 0", () => {
  const ds = getExample("chennai_port_pumps");
  assert.ok(ds, "Expected chennai_port_pumps twin");
  const targetLp = (ds.location_products ?? []).find((lp) => lp.product && lp.location);
  assert.ok(targetLp, "Expected at least one location_product in electra");

  const dsZeroLt = structuredClone(ds);
  const lp0 = dsZeroLt.location_products!.find((x) => x.location === targetLp.location && x.product === targetLp.product)!;
  lp0.safety_stock = {
    method: "service_level",
    service_level: 0.95,
    demand_cv: 0.25,
    lead_time_std_days: 0,
    review_period_days: 7,
    distribution: "normal",
  };
  const plan0 = runPlan(dsZeroLt);
  const node0 = plan0.nodes.find((n) => n.location === targetLp.location && n.product === targetLp.product);

  const dsHighLt = structuredClone(dsZeroLt);
  const lpHigh = dsHighLt.location_products!.find((x) => x.location === targetLp.location && x.product === targetLp.product)!;
  lpHigh.safety_stock = {
    ...lp0.safety_stock,
    lead_time_std_days: 6,
  };
  const planHigh = runPlan(dsHighLt);
  const nodeHigh = planHigh.nodes.find((n) => n.location === targetLp.location && n.product === targetLp.product);

  assert.ok(node0 && nodeHigh);
  assert.ok(
    (nodeHigh.buckets[0]?.safety_stock ?? 0) > (node0.buckets[0]?.safety_stock ?? 0),
    `Expected higher safety stock with σ_L=6d (${nodeHigh.buckets[0]?.safety_stock}) than σ_L=0d (${node0.buckets[0]?.safety_stock})`,
  );
});

test("S4-004: Schema exposes advanced_planning (PP/DS) and Critical Ratio / σ_L fields; example twins flag manufactured FGs", () => {
  const lpProps = (DATASET_SCHEMA_DEFS.LocationProduct.properties ?? {}) as Record<string, unknown>;
  assert.ok(lpProps.advanced_planning, "LocationProduct must define advanced_planning");

  const ssProps = (DATASET_SCHEMA_DEFS.SafetyStockPolicy.properties ?? {}) as Record<string, unknown>;
  assert.ok(ssProps.lead_time_std_days, "SafetyStockPolicy must define lead_time_std_days");
  assert.ok(ssProps.underage_cost, "SafetyStockPolicy must define underage_cost");
  assert.ok(ssProps.overage_cost, "SafetyStockPolicy must define overage_cost");

  const ds = getExample("chennai_port_pumps");
  assert.ok(ds, "Expected chennai_port_pumps twin");
  const flagged = (ds.location_products ?? []).filter((lp) => lp.advanced_planning === true);
  assert.ok(flagged.length > 0, "Manufactured FG location_products in example twin should default advanced_planning=true");
});

test("S4-005: Strategy runtime specs cover all 5 SAP strategies and UI exposes PIR, pMRP, MILP Inspector, Planning File & PP/DS Heuristics/Optimizer", () => {
  for (const code of ["MTS", "MTS_CONSUME", "MTO", "ATO", "ASSEMBLY"]) {
    const spec = STRATEGY_BEHAVIOR[code];
    assert.ok(spec && spec.sapCode && spec.pirRole && spec.soRole && spec.safetyStockGuidance);
  }
  assert.match(readFile("scp/web/src/pages/Demand.tsx"), /Release consensus as PIRs/);
  assert.match(readFile("scp/web/src/pages/Plan.tsx"), /Net-Change Planning File/);
  assert.match(readFile("scp/web/src/pages/Plan.tsx"), /Run MRP Live/);
  assert.match(readFile("scp/web/src/pages/Sop.tsx"), /sop-milp-inspector/);
  assert.match(readFile("scp/web/src/pages/Sop.tsx"), /pMRP/);
  assert.match(readFile("scp/web/src/pages/Schedule.tsx"), /DS Heuristics:/);
  assert.match(readFile("scp/web/src/pages/Schedule.tsx"), /DS Optimizer \(SA\)/);
  assert.match(readFile("scp/web/src/pages/Schedule.tsx"), /filter-ppds-only/);
  assert.match(readFile("scp/web/src/pages/Promising.tsx"), /atp-bop-flow-strip/);
});
