import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPlanActionQueue } from "../scp/web/src/lib/planActions.ts";
import { stageForPage } from "../scp/web/src/lib/processBlueprint.ts";
import type { Dataset, PlanResult } from "../scp/web/src/api/types.ts";

function makeDataset(): Dataset {
  return {
    settings: {
      company_name: "Coromandel Pumps",
      currency: "INR",
      planning_start: "2026-01-05",
      horizon_days: 84,
    },
    execution: { firm_zone_days: 14 },
    locations: [
      { id: "PL-CHN", name: "Chennai Factory", type: "plant" },
      { id: "DC-MUM", name: "Mumbai DC", type: "dc" },
      { id: "CUST-1", name: "Metro Infra", type: "customer" },
    ],
    products: [
      { id: "PUMP-5HP", name: "Submersible Pump 5HP", type: "FG" },
      { id: "MOTOR-5HP", name: "Copper Stator 5HP", type: "RAW" },
    ],
    resources: [
      { id: "CNC-01", name: "CNC Winding Line 1", location: "PL-CHN" },
    ],
  } as unknown as Dataset;
}

function makePlan(overrides: Partial<PlanResult> = {}): PlanResult {
  return {
    ok: true,
    currency: "INR",
    carrying_rate: 0.2,
    buckets: [{ label: "W01", start: "2026-01-05", end: "2026-01-12" }],
    kpis: {
      on_time_fill_rate: 0.85,
      on_time_qty: 850,
      independent_demand: 1000,
      orders_make: 4,
      orders_buy: 5,
      orders_transfer: 2,
      total_cost: 500000,
      inventory_value_avg: 120000,
      inventory_value_start: 100000,
      inventory_value_end: 130000,
      max_utilization: 1.95,
    },
    nodes: [
      {
        location: "PL-CHN",
        product: "PUMP-5HP",
        llc: 0,
        buckets: [{ at_risk: 150 }],
      },
    ],
    resources: [
      {
        resource: "CNC-01",
        buckets: [{ bucket: 0, utilization: 1.95 }],
      },
    ],
    orders: [
      {
        id: "PO-1",
        kind: "buy",
        location: "PL-CHN",
        product: "MOTOR-5HP",
        qty: 200,
        start_date: "2026-01-03",
        due_date: "2026-01-10",
        convertible: true,
      },
      {
        id: "MO-1",
        kind: "make",
        location: "PL-CHN",
        product: "PUMP-5HP",
        qty: 100,
        start_date: "2026-01-08",
        due_date: "2026-01-14",
        convertible: true,
      },
    ],
    exceptions: [
      { severity: "error", code: "LATE_DEMAND", location: "PL-CHN", product: "PUMP-5HP", message: "Late" },
    ],
    ...overrides,
  } as unknown as PlanResult;
}

describe("Supply Plan Next-Steps Action Queue & FlowRibbon Scope", () => {
  it("prioritizes shortages, capacity overload, firm-zone orders, and urgent POs in order", () => {
    const actions = buildPlanActionQueue(makePlan(), makeDataset(), { hasManufacturing: true });
    assert.deepEqual(
      actions.map((a) => a.id),
      ["shortages", "capacity", "firm", "buying"],
    );
    assert.deepEqual(
      actions.map((a) => a.step),
      [1, 2, 3, 4],
    );
    // Worst shortage deep-links directly into MD04 node
    assert.deepEqual(actions[0].ctaRoute, ["plan", "node", "PL-CHN", "PUMP-5HP"]);
    assert.equal(actions[0].severity, "critical");
    // Capacity overload deep-links into peak resource and PP/DS for manufacturing
    assert.deepEqual(actions[1].ctaRoute, ["plan", "capacity", "CNC-01"]);
    assert.deepEqual(actions[1].secondaryRoute, ["schedule"]);
    // Urgent past-due buy flagged as warning
    assert.equal(actions[3].severity, "warning");
    assert.ok(actions[3].metric.includes("past-due"));
  });

  it("adapts capacity guidance for non-manufacturing retail profiles (routes to S&OP instead of PP/DS)", () => {
    const actions = buildPlanActionQueue(makePlan(), makeDataset(), { hasManufacturing: false });
    const cap = actions.find((a) => a.id === "capacity");
    assert.ok(cap);
    assert.deepEqual(cap.secondaryRoute, ["sop"]);
    assert.ok(!cap.secondaryLabel?.includes("PP/DS"));
  });

  it("returns a clean healthy ready-to-execute card when zero shortages, overloads, or urgent actions exist", () => {
    const healthyPlan = makePlan({
      kpis: {
        on_time_fill_rate: 1,
        on_time_qty: 1000,
        independent_demand: 1000,
        orders_make: 0,
        orders_buy: 0,
        orders_transfer: 0,
        total_cost: 100000,
        inventory_value_avg: 50000,
        inventory_value_start: 50000,
        inventory_value_end: 50000,
        max_utilization: 0.72,
      } as PlanResult["kpis"],
      nodes: [{ location: "PL-CHN", product: "PUMP-5HP", llc: 0, buckets: [{ at_risk: 0 }] }] as PlanResult["nodes"],
      resources: [{ resource: "CNC-01", buckets: [{ bucket: 0, utilization: 0.72 }] }] as PlanResult["resources"],
      orders: [],
      exceptions: [],
    });
    const actions = buildPlanActionQueue(healthyPlan, makeDataset(), { hasManufacturing: true });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].id, "healthy");
    assert.equal(actions[0].severity, "ok");
  });

  it("keeps FlowRibbon strictly scoped to the 7 planning spine pages and never falsely highlights Stage 7 on Home, Buying, or Tower", () => {
    assert.equal(stageForPage("demand")?.step, 2);
    assert.equal(stageForPage("policy")?.step, 3);
    assert.equal(stageForPage("sop")?.step, 4);
    assert.equal(stageForPage("promise")?.step, 5);
    assert.equal(stageForPage("plan")?.step, 6);
    assert.equal(stageForPage("schedule")?.step, 7);
    assert.equal(stageForPage("home"), null);
    assert.equal(stageForPage("buying"), null);
    assert.equal(stageForPage("tower"), null);
    assert.equal(stageForPage("finance"), null);
  });
});
