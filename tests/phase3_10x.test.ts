import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples.ts";
import {
  runHierarchicalForecast,
} from "../server/engine/demandIntel.ts";

test("Phase 3.3: N-Level Hierarchical Forecasting with Exact WLS-MinT achieves <1e-6 coherence error across arbitrary N levels", () => {
  const ds = getExample("kitchenware_network")!;

  // 6-level full hierarchy: Total -> Region -> Channel -> Location -> Family -> SKU
  const full6 = runHierarchicalForecast(ds, {
    levels: ["total", "region", "channel", "location", "family", "sku"],
  });
  assert.equal(full6.ok, true);
  assert.deepEqual(full6.levels, ["total", "region", "channel", "location", "family", "sku"]);
  assert.ok(full6.leaf_count > 0, "Expected leaf nodes");
  assert.ok(full6.node_count > full6.leaf_count, "Expected aggregate nodes above leaves");
  assert.ok(
    full6.max_coherence_error < 1e-6,
    `Expected exact WLS-MinT coherence (<1e-6), got ${full6.max_coherence_error}`,
  );
  assert.ok(full6.summary.mint_total > 0);

  // Verify every requested level is populated in the output tree
  for (const lvl of full6.levels) {
    assert.ok(
      full6.nodes.some((n) => n.level === lvl),
      `Expected hierarchy nodes at level '${lvl}'`,
    );
  }

  // 4-level Geo hierarchy subset must also be strictly coherent
  const geo4 = runHierarchicalForecast(ds, {
    levels: ["total", "region", "family", "sku"],
  });
  assert.equal(geo4.ok, true);
  assert.deepEqual(geo4.levels, ["total", "region", "family", "sku"]);
  assert.ok(
    geo4.max_coherence_error < 1e-6,
    `Expected 4-level WLS-MinT coherence (<1e-6), got ${geo4.max_coherence_error}`,
  );
});
