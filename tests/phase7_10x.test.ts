import test from "node:test";
import assert from "node:assert/strict";
import { listExamples, getExample } from "../server/examples";
import { validateDataset, runPlan } from "../server/engine/core";
import { runForecast } from "../server/engine/forecast";
import { runInventory } from "../server/engine/planning";
import { runWarehouse } from "../server/engine/analytics";

const NEW_PACKS = [
  "pharma_cold_chain",
  "auto_tier1_ev",
  "apparel_omnichannel",
  "cpg_fresh_dairy",
  "semicon_electronics",
];

test("Phase 7.1: Gallery exposes every industry example with metadata and 0 blocking validation errors", () => {
  const list = listExamples();
  for (const name of NEW_PACKS) assert.ok(list.some((x) => x.name === name), `missing example ${name}`);

  for (const meta of list) {
    assert.ok(meta.industry && meta.industry.length > 0, `${meta.name} missing industry`);
    assert.ok(meta.tagline && meta.tagline.length > 0, `${meta.name} missing tagline`);
    assert.ok(Array.isArray(meta.highlights) && meta.highlights.length >= 2, `${meta.name} missing highlights`);

    const ds = getExample(meta.name);
    assert.ok(ds, `getExample(${meta.name}) returned null`);
    const v = validateDataset(ds);
    const errors = v.issues.filter((i) => i.severity === "error");
    assert.equal(v.blocking, false, `${meta.name} has blocking errors: ${JSON.stringify(errors)}`);
  }
});

test("Phase 7.1 + 7.3: All 5 new industry vertical packs plan, forecast (19 models), and optimize MEIO cleanly", () => {
  for (const name of NEW_PACKS) {
    const ds = getExample(name)!;
    assert.ok(ds, `Missing pack ${name}`);

    const plan = runPlan(ds);
    assert.equal(plan.ok, true, `${name} runPlan failed`);
    assert.ok((plan.orders ?? []).length > 0, `${name} produced 0 planned orders`);

    const fc = runForecast(ds);
    assert.equal(fc.ok, true, `${name} runForecast failed`);
    assert.ok(fc.series.length > 0, `${name} has 0 forecast series`);
    assert.equal(
      fc.series[0].leaderboard.length,
      19,
      `${name} expected 19 evaluated forecast models, got ${fc.series[0].leaderboard.length}`,
    );

    const inv = runInventory(ds);
    assert.equal(inv.ok, true, `${name} runInventory failed`);
    assert.ok(inv.totals && inv.totals.single_ss_value >= inv.totals.meio_ss_value - 1e-6, `${name} MEIO should not exceed single-echelon`);
  }
});

test("Phase 7.3: Pharma Cold-Chain vertical ships populated WMS cold-vault bins & FEFO batches", () => {
  const ds = getExample("pharma_cold_chain")!;
  assert.ok((ds.bins ?? []).length >= 4, "Expected pre-configured cold-vault bins");
  const coldLoc = ds.bins![0].location;
  const wh = runWarehouse(ds, coldLoc);
  assert.ok(wh.bins.length >= 4, "Expected warehouse view bins");
  assert.ok(wh.bins.some((b) => b.product && b.qty > 0), "Expected at least one occupied cold-vault bin");
});
