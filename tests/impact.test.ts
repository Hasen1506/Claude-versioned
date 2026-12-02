/**
 * Phase 6 Unit & Causal Integration Tests:
 * Tests Live Impact Delta calculation, PP/DS Board filtering + multi-step routing link extraction,
 * and Control Tower KPI causal trace generation against real engine outputs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples.ts";
import { runPlan } from "../server/engine/core.ts";
import { runSchedule } from "../server/engine/schedule.ts";
import { runFinance, runTower } from "../server/engine/analytics.ts";
import { runInventory, runPromise } from "../server/engine/planning.ts";
import {
  buildKpiCausalTrace,
  capturePlanMetrics,
  computeImpactDelta,
  describeChangedParts,
  filterScheduleBoard,
} from "../scp/web/src/lib/impact.ts";
import type { Dataset } from "../server/types.ts";

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

test("Phase 6.1: capturePlanMetrics & computeImpactDelta quantify cross-module shock polarity accurately", () => {
  const base = clone(getExample("chennai_port_pumps")!) as Dataset;
  const shocked = clone(base);
  for (const d of (shocked.demand ?? []).slice(0, 8)) d.qty = Math.round(d.qty * 1.45);
  for (const ps of shocked.purchasing_sources ?? []) ps.lead_time_days = (ps.lead_time_days ?? 7) + 14;

  const baseRuns = {
    plan: { data: runPlan(base, false) as never },
    schedule: { data: runSchedule(base) as never },
    finance: { data: runFinance(base) as never },
    inventory: { data: runInventory(base) as never },
    promise: { data: runPromise(base, "entry") as never },
    tower: { data: runTower(base) as never },
  };
  const shockRuns = {
    plan: { data: runPlan(shocked, false) as never },
    schedule: { data: runSchedule(shocked) as never },
    finance: { data: runFinance(shocked) as never },
    inventory: { data: runInventory(shocked) as never },
    promise: { data: runPromise(shocked, "entry") as never },
    tower: { data: runTower(shocked) as never },
  };

  const s0 = capturePlanMetrics(baseRuns, base as never, 1);
  const s1 = capturePlanMetrics(shockRuns, shocked as never, 2);
  assert.ok(s0 && s1, "Both before and after snapshots capture metrics");
  assert.ok(s0!.servicePct !== null && s0!.totalCost !== null && s0!.lateOrders !== null && s0!.inventoryValue !== null && s0!.minCash !== null,
    `All 5 cross-module metrics must populate from live engine results (got ${JSON.stringify(s0)})`);

  const delta = computeImpactDelta(s0, s1, ["demand", "purchasing_sources"]);
  assert.ok(delta, "Delta computed");
  assert.equal(delta!.triggerLabel, "Edited Demand, Suppliers");
  assert.equal(delta!.hasChanges, true, "Shock produces measurable metric shifts");

  const cost = delta!.metrics.find((m) => m.id === "cost")!;
  assert.ok(cost.delta !== null && cost.delta > 0, "Cost increases under 45% demand & lead-time shock");
  assert.equal(cost.polarity, "bad", "Higher cost has bad polarity");

  // Verify opposite polarity: cost going down is 'good', service going up is 'good'
  const reverse = computeImpactDelta(s1, s0, ["demand"]);
  const revCost = reverse!.metrics.find((m) => m.id === "cost")!;
  assert.equal(revCost.polarity, "good", "Lower cost has good polarity");
  assert.equal(describeChangedParts([]), "Plan recalculated");
});

test("Phase 6.2: filterScheduleBoard filters late orders, bottlenecks, search queries, and extracts routing links", () => {
  const ds = clone(getExample("kitchenware_network")!) as Dataset;
  const sched = runSchedule(ds) as never;
  const prodNames = Object.fromEntries((ds.products ?? []).map((p) => [p.id, p.name || p.id]));

  const all = filterScheduleBoard(sched, { lateOnly: false, bottleneckOnly: false, query: "" }, prodNames);
  assert.ok(all.matchingOrderIds.size > 0, "All mode includes all scheduled orders");
  assert.ok(all.routingLinks.length > 0, "Multi-step kitchenware orders produce directed routing links");
  assert.ok(all.bottleneckResourceIds.size >= 1, "At least one bottleneck resource identified");

  const late = filterScheduleBoard(sched, { lateOnly: true, bottleneckOnly: false, query: "" }, prodNames);
  assert.equal(late.matchingOrderIds.size, late.lateCount, "Late-only filter isolates exactly late orders");
  assert.ok(late.matchingOrderIds.size <= all.matchingOrderIds.size, "Late filter is subset of all orders");

  const bn = filterScheduleBoard(sched, { lateOnly: false, bottleneckOnly: true, query: "" }, prodNames);
  assert.ok(bn.visibleResourceIds.size <= all.visibleResourceIds.size && bn.visibleResourceIds.size >= 1, "Bottleneck filter narrows resources");

  const firstOrder = (sched as { orders: { id: string }[] }).orders[0];
  const searched = filterScheduleBoard(sched, { lateOnly: false, bottleneckOnly: false, query: firstOrder.id }, prodNames);
  assert.equal(searched.matchingOrderIds.size, 1, "Order ID search narrows to exact order");
  assert.ok(searched.matchingOrderIds.has(firstOrder.id), "Matched order ID equals queried order");
});

test("Phase 6.3: buildKpiCausalTrace produces structured root causes & action jumps across all KPI families", () => {
  const ds = clone(getExample("kitchenware_network")!) as Dataset;
  const runs = {
    plan: { data: runPlan(ds, false) as never },
    schedule: { data: runSchedule(ds) as never },
    finance: { data: runFinance(ds) as never },
    inventory: { data: runInventory(ds) as never },
    promise: { data: runPromise(ds, "entry") as never },
    tower: { data: runTower(ds) as never },
  };

  for (const kpiId of ["otif_confirmed", "schedule_adherence", "cash_to_cash", "forecast_accuracy"]) {
    const trace = buildKpiCausalTrace(kpiId, runs);
    assert.ok(trace.summary.length > 10, `${kpiId}: produces readable causal summary`);
    assert.ok(trace.actions.length >= 2, `${kpiId}: provides actionable navigation jumps`);
    assert.ok(trace.actions.every((a) => a.href.startsWith("#/")), `${kpiId}: all action links are valid hash routes`);
  }
});
