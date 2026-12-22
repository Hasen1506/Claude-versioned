/**
 * Phase 2 10x Enterprise Verification Tests:
 *   2.1 Fixes compared by planning each one again
 *   2.2 Full-Network Master Data Hygiene Auditor & Atomic Auto-Repair Engine
 *   2.3 Universal Multi-Sheet ERP Onboarding Auto-Detector, Fuzzy Mapper & Bootstrapper
 */
import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples.ts";
import { computePlanBundle } from "../server/engine/core.ts";
import { applyEdits, compareFixes, runTower } from "../server/engine/tower.ts";
import { applyMasterRepairs, auditMasterData } from "../scp/web/src/lib/masterClean.ts";
import {
  analyzeErpWorkbook,
  detectSheetEntity,
  SAMPLE_MESSY_ERP_SHEETS,
} from "../scp/web/src/lib/erpWorkbook.ts";
import type { Dataset } from "../scp/web/src/api/types.ts";

test("2.1 compared fixes are the plan before and after the edits, not an estimate", () => {
  const ds = getExample("kitchenware_network") as never;
  const res = compareFixes(ds, 3);
  const before = computePlanBundle(ds).plan;
  assert.equal(res.money_at_risk, runTower(ds).money_at_risk);
  assert.ok(res.problems.length > 0, "the example has a problem with a fix");
  for (const o of res.problems.flatMap((p) => p.options)) {
    const changed = applyEdits(ds, o.edits);
    const after = computePlanBundle(changed).plan;
    assert.equal(o.risk_after, runTower(changed).money_at_risk);
    assert.equal(o.on_time_after, after.kpis.on_time_fill_rate);
    assert.ok(Math.abs(o.cost_change - (after.kpis.total_cost - before.kpis.total_cost)) < 0.01);
  }
});

test("2.2 auditMasterData & applyMasterRepairs detect and atomically heal all major master-data faults", () => {
  const base = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  // Inject 6 distinct real-world ERP faults
  base.location_products![0].on_hand = -42; // negative stock
  const fg = base.products!.find((p) => p.type === "FG")!;
  fg.price = 0; // missing price
  base.purchasing_sources![0].lead_time_days = 0; // bad zero lead time
  base.production_sources![0].components!.push({
    product: base.production_sources![0].product,
    qty: 1,
    scrap: 0,
    fixed_qty: false,
    change: "",
  }); // BOM self-cycle
  base.demand!.push({
    id: "DEM-ORPHAN-1",
    location: "ORPHAN-DC-99",
    product: "ORPHAN-SKU-99",
    date: base.settings.planning_start,
    qty: 50,
    kind: "sales_order",
    priority: 1,
  } as unknown as NonNullable<Dataset["demand"]>[number]);

  const before = auditMasterData(base);
  assert.ok(before.critical_count >= 4, `Expected >=4 critical findings, got ${before.critical_count}`);
  assert.ok(before.findings.some((f) => f.category === "stock"));
  assert.ok(before.findings.some((f) => f.category === "valuation"));
  assert.ok(before.findings.some((f) => f.category === "lead_times"));
  assert.ok(before.findings.some((f) => f.category === "bom_routing"));
  assert.ok(before.findings.some((f) => f.category === "orphans"));

  const repaired = applyMasterRepairs(base);
  assert.ok(repaired.applied >= 5, `Expected >=5 repairs applied, got ${repaired.applied}`);

  const after = auditMasterData(repaired.dataset);
  assert.ok(after.score > before.score, `Expected score to improve (${before.score} -> ${after.score})`);
  assert.equal(after.findings.filter((f) => f.category === "stock").length, 0);
  assert.equal(after.findings.filter((f) => f.category === "orphans").length, 0);
  assert.equal(after.findings.filter((f) => f.category === "bom_routing").length, 0);
});

test("2.3 Universal Multi-Sheet ERP Onboarding auto-detects sheets, bootstraps missing nodes, and runs hygiene", () => {
  // Check individual sheet detection
  assert.equal(detectSheetEntity("MB52_Stock_OnHand", ["Plant_Code", "Item_No", "SOH_Qty"]).entity, "location_products");
  assert.equal(detectSheetEntity("Transport_Routes", ["From_Site", "To_Site", "Transit_Days"]).entity, "lanes");
  assert.equal(detectSheetEntity("Weekly_Demand_Orders", ["Ship_To", "SKU_Code", "Delivery_Date", "Order_Qty"]).entity, "demand");

  const base = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  const preview = analyzeErpWorkbook(SAMPLE_MESSY_ERP_SHEETS, base, {
    replaceExisting: true,
    autoHygiene: true,
  });

  assert.equal(preview.sheets.length, 6);
  assert.equal(preview.sheets.filter((s) => s.entity === "unknown").length, 0, "All 6 ERP sheets must be recognized");
  assert.ok(preview.bootstrappedLocations.includes("BLR-DC"), "Should bootstrap orphan DC BLR-DC");
  assert.ok(preview.bootstrappedProducts.includes("VLV-300"), "Should bootstrap orphan SKU VLV-300");
  assert.ok(preview.hygieneBefore.score < 70, `Raw messy ERP pack should score < 70, got ${preview.hygieneBefore.score}`);
  assert.ok(preview.hygieneAfter.score > preview.hygieneBefore.score, "Auto-hygiene must significantly raise score");
  assert.ok(preview.hygieneFixesApplied >= 5, `Expected >=5 auto-fixes, got ${preview.hygieneFixesApplied}`);
  assert.ok(preview.resultingDataset.locations!.some((l) => l.id === "BLR-DC"));
  assert.ok(preview.resultingDataset.products!.some((p) => p.id === "VLV-300"));
});
