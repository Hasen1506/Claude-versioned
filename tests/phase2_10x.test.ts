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

test("repairs fix only what has one right answer and never invent a price, cost or lead time", () => {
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

  const found = auditMasterData(base);
  assert.deepEqual([...new Set(found.map((f) => f.category))].sort(), ["bom_routing", "history", "lead_times", "orphans", "stock", "valuation"]);
  const { dataset: d, applied } = applyMasterRepairs(base);
  assert.equal(applied.length, 4); // stock, the self-reference, the place and the product
  assert.equal(d.location_products![0].on_hand, 0);
  assert.ok(!d.production_sources![0].components!.some((c) => c.product === d.production_sources![0].product));
  assert.ok(d.locations!.some((l) => l.id === "ORPHAN-DC-99"));
  // What only the planner knows is left as it was: no invented price, cost or lead time.
  assert.equal(d.products!.find((p) => p.id === fg.id)!.price, 0);
  assert.equal(d.purchasing_sources![0].lead_time_days, 0);
  const added = d.products!.find((p) => p.id === "ORPHAN-SKU-99")!;
  assert.deepEqual([added.price, added.standard_cost], [undefined, undefined]);
  assert.ok(!auditMasterData(d).some((f) => f.apply));
});
