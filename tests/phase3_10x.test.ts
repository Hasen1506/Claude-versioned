import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples.ts";
import {
  runDemandSensing,
  runHierarchicalForecast,
} from "../server/engine/demandIntel.ts";

test("Phase 3.1: Short-Term Demand Sensing enforces monotonic decay weights and firm open-order floor", () => {
  const ds = structuredClone(getExample("kitchenware_network")!);
  const res = runDemandSensing(ds, { horizon_weeks: 4, alpha: 0.7, decay: 0.5 });

  assert.equal(res.ok, true);
  assert.equal(res.horizon_weeks, 4);
  assert.equal(res.decay_weights.length, 4);

  // Decay weights must strictly decrease across weeks 1..4
  for (let i = 1; i < res.decay_weights.length; i++) {
    assert.ok(
      res.decay_weights[i].weight < res.decay_weights[i - 1].weight,
      `Expected decay weight W${i + 1} < W${i}`,
    );
  }

  // Every sensed bucket across every series must be floored by firm open orders
  assert.ok(res.series.length > 0, "Expected non-empty sensed series");
  for (const s of res.series) {
    for (const b of s.buckets) {
      assert.ok(
        b.sensed_qty + 1e-6 >= b.open_orders_qty,
        `Sensed qty (${b.sensed_qty}) fell below open orders (${b.open_orders_qty}) for ${s.product}`,
      );
    }
  }

  // Injecting a massive Week-1 sales order surge must push sensed demand strictly above baseline
  const target = res.series[0];
  ds.demand = [
    ...(ds.demand ?? []),
    {
      id: "SO-SURGE-TEST",
      kind: "sales_order",
      location: target.location,
      product: target.product,
      date: ds.settings.planning_start,
      qty: Math.max(500, Math.round(target.baseline_horizon_qty * 3)),
      priority: 1,
      customer: "BIG-BUYER",
    } as any,
  ];
  const surged = runDemandSensing(ds, { horizon_weeks: 4, alpha: 0.7, decay: 0.5 });
  const surgedRow = surged.series.find(
    (r) => r.location === target.location && r.product === target.product,
  );
  assert.ok(surgedRow, "Target series should exist after surge");
  assert.ok(
    surgedRow.sensed_horizon_qty > surgedRow.baseline_horizon_qty,
    "Order surge must lift sensed demand above baseline",
  );
  assert.equal(surgedRow.signal, "surge");
});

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
