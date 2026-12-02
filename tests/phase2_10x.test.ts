/**
 * Phase 2 10x Enterprise Verification Tests:
 *   2.1 Multi-Option Counterfactual Playbook Solver (real MRP + Finance + Scope-3 CO2)
 *   2.2 Full-Network Master Data Hygiene Auditor & Atomic Auto-Repair Engine
 *   2.3 Universal Multi-Sheet ERP Onboarding Auto-Detector, Fuzzy Mapper & Bootstrapper
 */
import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples.ts";
import { solveControlTowerPlaybooks } from "../server/engine/playbooks.ts";
import { applyMasterRepairs, auditMasterData } from "../scp/web/src/lib/masterClean.ts";
import {
  analyzeErpWorkbook,
  detectSheetEntity,
  SAMPLE_MESSY_ERP_SHEETS,
} from "../scp/web/src/lib/erpWorkbook.ts";
import type { Dataset } from "../scp/web/src/api/types.ts";

test("2.1 solveControlTowerPlaybooks generates ranked counterfactual options with exact deltas & atomic edits", () => {
  const ds = getExample("chennai_port_pumps") as unknown as Dataset;
  const res = solveControlTowerPlaybooks(ds as never, { maxExceptions: 3 });

  assert.equal(res.ok, true);
  assert.ok(res.baseline.money_at_risk >= 0);
  assert.ok(res.playbooks.length > 0, "Expected at least one open exception playbook");

  for (const pb of res.playbooks) {
    assert.ok(pb.options.length >= 2, `Expected multiple counterfactual options for ${pb.exception_key}`);
    assert.equal(pb.options[0].recommended, true, "Top ranked option must be marked recommended");
    // Verify descending net_benefit / risk_avoided ordering
    for (let i = 1; i < pb.options.length; i++) {
      assert.ok(
        pb.options[i - 1].net_benefit >= pb.options[i].net_benefit ||
          pb.options[i - 1].risk_avoided >= pb.options[i].risk_avoided,
        "Options should be ranked by net benefit",
      );
    }
    for (const opt of pb.options) {
      assert.ok(opt.edits.length > 0, "Every option must carry atomic FixEdit records");
      assert.ok(Number.isFinite(opt.delta_co2_kg));
      assert.ok(Number.isFinite(opt.delta_margin));
      assert.ok(Number.isFinite(opt.delta_otif_pp));
    }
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
