import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getExample, listExamples, SCENARIOS } from "../server/examples";
import { runFinance, runScenarioProof, runTower } from "../server/engine/analytics";
import { runPlan } from "../server/engine/core";
import { createPurchaseOrders } from "../server/engine/execution";
import { runPromise, runPurchasing } from "../server/engine/planning";
import {
  cleanCompanyDisplayName,
  safeDiv,
  safePct,
  validateDemandInput,
} from "../scp/web/src/lib/safeMath";
import { TWIN_CATALOG } from "../scp/web/src/lib/twins";
import { buildExecutiveDigest } from "../scp/web/src/lib/workspaceMode";

describe("SAPINAXIS 67 Public Launch QA Verification", () => {
  it("safeMath guards NaN/Infinity/div-by-zero and validates demand inputs", () => {
    assert.equal(safeDiv(10, 0, -1), -1);
    assert.equal(safeDiv(Number.NaN, 5, 0), 0);
    assert.equal(safePct(25, 100), 0.25);
    assert.equal(safePct(10, 0), 0);

    const neg = validateDemandInput("-50");
    assert.equal(neg.valid, false);
    assert.equal(neg.severity, "error");

    const huge = validateDemandInput("250000");
    assert.equal(huge.valid, true);
    assert.equal(huge.severity, "warning");
    assert.equal(huge.value, 250000);

    const good = validateDemandInput("1200");
    assert.equal(good.valid, true);
    assert.equal(good.severity, "ok");
    assert.equal(good.value, 1200);

    const badText = validateDemandInput("abc");
    assert.equal(badText.valid, false);

    assert.equal(
      cleanCompanyDisplayName("Coromandel Pumps Ltd (Chennai, fictional)"),
      "Coromandel Pumps Ltd",
    );
  });

  it("all 12 Industry Digital Twins in TWIN_CATALOG resolve to real server examples", () => {
    const serverExamples = listExamples();
    const serverNames = new Set(serverExamples.map((e) => e.name));
    assert.equal(TWIN_CATALOG.length, 12);
    for (const twin of TWIN_CATALOG) {
      assert.ok(serverNames.has(twin.id), `Missing server twin: ${twin.id}`);
      const ds = getExample(twin.id);
      assert.ok(ds && ds.products.length > 0, `Empty dataset for twin: ${twin.id}`);
    }
  });

  it("Coromandel Pumps has 52-week sales history and positive, reconciled cost-to-serve margins", () => {
    const ds = getExample("chennai_port_pumps");
    assert.ok(ds, "chennai_port_pumps dataset must exist");
    assert.ok(
      (ds.history ?? []).length >= 150,
      `Expected >= 150 weekly history rows, got ${(ds.history ?? []).length}`,
    );

    const fin = runFinance(ds);
    assert.equal(fin.reconciliation.reconciled, true, "Finance reconciliation must balance");
    assert.ok(fin.serve.length > 0, "Cost-to-serve rows must exist");
    for (const row of fin.serve) {
      const m = row.margin_pct ?? 0;
      assert.ok(Number.isFinite(m), `Non-finite margin on ${row.product}`);
      assert.ok(
        m > 0 && m < 0.95,
        `Expected realistic positive margin fraction for ${row.customer}/${row.product}, got ${m}`,
      );
    }
  });

  it("createPurchaseOrders works cleanly with both { id } and { requisition_id } line payloads", () => {
    const ds = getExample("chennai_port_pumps");
    assert.ok(ds);
    const purchasing = runPurchasing(ds);
    const reqs = purchasing.requisitions.filter((r) => !r.covered && r.supplier);
    assert.ok(reqs.length > 0, "Expected at least one uncovered purchase requisition");

    const first = reqs[0];
    // Test payload using `requisition_id`
    const res1 = createPurchaseOrders(structuredClone(ds), [
      {
        requisition_id: first.id,
        supplier: first.supplier || "",
        product: first.product,
        location: first.location,
        qty: first.qty,
        need_date: first.need_date,
        release_date: first.release_date,
      },
    ]);
    assert.equal(res1.report.created.length, 1, "Expected 1 PO created via requisition_id");
    assert.equal(Object.keys(res1.report.skipped).length, 0, "Expected 0 skipped lines");

    // Test legacy payload using `id`
    const res2 = createPurchaseOrders(structuredClone(ds), [
      {
        id: first.id,
        supplier: first.supplier || "",
        product: first.product,
        location: first.location,
        qty: first.qty,
        need_date: first.need_date,
        release_date: first.release_date,
      } as unknown as Parameters<typeof createPurchaseOrders>[1][number],
    ]);
    assert.equal(res2.report.created.length, 1, "Expected 1 PO created via legacy id field");
    for (const key of Object.keys(res2.report.skipped)) {
      assert.ok(!key.includes("undefined"), "Skipped key must not contain undefined");
    }
  });

  it("runScenarioProof covers all 11 canonical stages across s1-coffee, s2-network, and s3-monsoon", () => {
    const CANONICAL_STAGES = new Set([
      "readiness",
      "network",
      "demand",
      "plan",
      "inventory",
      "sop",
      "schedule",
      "promise",
      "finance",
      "execution",
      "tower",
    ]);

    const provenStages = new Set<string>();
    for (const sc of SCENARIOS) {
      for (const st of sc.stages) {
        assert.ok(CANONICAL_STAGES.has(st), `Invalid scenario stage metadata: ${st}`);
      }
      const rep = runScenarioProof(sc.id);
      assert.ok(rep, `Scenario report missing for ${sc.id}`);
      assert.equal(rep.ok, true, `Scenario ${sc.id} failed proof checks`);
      assert.ok(rep.steps.length > 0, `Scenario ${sc.id} returned zero steps`);
      for (const step of rep.steps) {
        const stepPassed = !step.error && step.checks.every((c) => c.passed);
        for (const tag of step.stage.split("+")) {
          const clean = tag.trim();
          assert.ok(CANONICAL_STAGES.has(clean), `Unknown step stage tag '${clean}' in ${sc.id}`);
          if (stepPassed) provenStages.add(clean);
        }
      }
    }

    assert.equal(
      provenStages.size,
      11,
      `Expected 11/11 stages proven, got ${provenStages.size}: ${[...provenStages].join(", ")}`,
    );
  });

  it("buildExecutiveDigest keeps lateOrders <= totalOrders and finite KPIs", () => {
    const ds = getExample("chennai_port_pumps");
    assert.ok(ds);
    const plan = runPlan(ds);
    const fin = runFinance(ds);
    const tower = runTower(ds);
    const promise = runPromise(ds);

    const digest = buildExecutiveDigest(ds as never, plan as never, fin as never, tower as never, promise as never);
    assert.ok(digest.otif !== null && Number.isFinite(digest.otif));
    assert.ok(digest.otif >= 0 && digest.otif <= 1);
    assert.ok(digest.lateOrders >= 0);
    assert.ok(
      digest.lateOrders <= digest.totalOrders,
      `Invariant violated: lateOrders (${digest.lateOrders}) > totalOrders (${digest.totalOrders})`,
    );
    assert.ok(digest.marginPct !== null && Number.isFinite(digest.marginPct) && digest.marginPct > 0);
    assert.ok(digest.inventoryValue !== null && Number.isFinite(digest.inventoryValue));
  });
});
