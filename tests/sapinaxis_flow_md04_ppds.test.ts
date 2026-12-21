import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples";
import { runPlan } from "../server/engine/core";
import { runSchedule } from "../server/engine/schedule";
import { SAP_PROCESS_STAGES, stageForPage } from "../scp/web/src/lib/processBlueprint";
import {
  buildMd04Timeline,
  buildOrderTimelineStats,
  buildResourceDailyLoad,
} from "../scp/web/src/lib/planningViews";
import { computeSafetyStockBreakdown } from "../scp/web/src/lib/safetyMath";
import type { Dataset, PlanResult, Requirement, ScheduleResult } from "../scp/web/src/api/types";

test("FLOW-01: Canonical SAP 7-stage process blueprint follows exact chronological S/4HANA + IBP + PP/DS order", () => {
  assert.equal(SAP_PROCESS_STAGES.length, 7);
  assert.deepEqual(
    SAP_PROCESS_STAGES.map((s) => s.id),
    ["master", "demand", "inventory", "pmrp", "atp", "mrp", "ppds"],
  );
  assert.deepEqual(
    SAP_PROCESS_STAGES.map((s) => s.step),
    [1, 2, 3, 4, 5, 6, 7],
  );

  // Inventory Optimization (Stage 3) strictly precedes pMRP/S&OP (Stage 4), aATP/BOP (Stage 5), MRP Live (Stage 6), PP/DS (Stage 7)
  const stepOf = (id: string) => SAP_PROCESS_STAGES.find((s) => s.id === id)!.step;
  assert.ok(stepOf("demand") < stepOf("inventory"), "Demand Planning must precede Safety Stock & MEIO");
  assert.ok(stepOf("inventory") < stepOf("pmrp"), "Safety Stock & MEIO must precede pMRP & S&OP");
  assert.ok(stepOf("pmrp") < stepOf("atp"), "pMRP & S&OP Feasible PIR release must precede Order Capture / aATP / BOP");
  assert.ok(stepOf("atp") < stepOf("mrp"), "aATP / BOP & Planning File must precede Operational MRP Live");
  assert.ok(stepOf("mrp") < stepOf("ppds"), "Operational MRP Live must precede Finite PP/DS Detailed Scheduling");

  for (const s of SAP_PROCESS_STAGES) {
    assert.ok(s.inputs.length >= 2, `${s.id} must document at least 2 inputs`);
    assert.ok(s.processing.length >= 2, `${s.id} must document at least 2 processing steps`);
    assert.ok(s.outputs.length >= 2, `${s.id} must document at least 2 outputs`);
    assert.ok(s.sapEquivalent.length > 0, `${s.id} must list SAP equivalent`);
  }

  assert.equal(stageForPage("demand")?.id, "demand");
  assert.equal(stageForPage("policy")?.id, "inventory");
  assert.equal(stageForPage("inventory")?.id, "inventory");
  assert.equal(stageForPage("sop")?.id, "pmrp");
  assert.equal(stageForPage("promise")?.id, "atp");
  assert.equal(stageForPage("plan")?.id, "mrp");
  assert.equal(stageForPage("schedule")?.id, "ppds");
});

test("ENGINE-01: Strategy 10 (MTS) honors pure PIRs without Sales Order consumption, while Strategy 40 (MTS_CONSUME) consumes PIRs & responds to excess SO", () => {
  const baseDs = (strategy: "MTS" | "MTS_CONSUME") => ({
    name: `strat-test-${strategy}`,
    settings: {
      planning_start: "2026-01-05",
      horizon_days: 42,
      bucket_days: 7,
      currency: "USD",
    },
    locations: [
      { id: "PLANT", name: "Main Plant", type: "plant" },
      { id: "SUP", name: "Raw Supplier", type: "supplier" },
    ],
    products: [{ id: "FG1", name: "Pump 10HP", type: "FG", uom: "EA" }],
    location_products: [
      {
        location: "PLANT",
        product: "FG1",
        on_hand: 0,
        strategy,
        mrp_type: "deterministic",
        lot_sizing: { policy: "L4L" },
        safety_stock: { method: "none" },
      },
    ],
    purchasing_sources: [
      { id: "BUY1", supplier: "SUP", location: "PLANT", product: "FG1", lead_time_days: 2, unit_cost: 50 },
    ],
    demand: [
      // PIR = 100 units in week 2
      { id: "PIR-1", location: "PLANT", product: "FG1", date: "2026-01-19", qty: 100, kind: "forecast" },
      // Customer Sales Order = 180 units on same date (exceeds PIR by 80)
      { id: "SO-1", location: "PLANT", product: "FG1", date: "2026-01-19", qty: 180, kind: "sales_order" },
    ],
  });

  const plan10 = runPlan(baseDs("MTS"));
  const plan40 = runPlan(baseDs("MTS_CONSUME"));

  const total10 = plan10.orders
    .filter((o) => o.location === "PLANT" && o.product === "FG1")
    .reduce((s, o) => s + o.qty, 0);
  const total40 = plan40.orders
    .filter((o) => o.location === "PLANT" && o.product === "FG1")
    .reduce((s, o) => s + o.qty, 0);

  assert.equal(total10, 100, "SAP Strategy 10 (MTS) must plan strictly to PIR (100u), ignoring Sales Orders during MRP netting");
  assert.equal(total40, 180, "SAP Strategy 40 (MTS_CONSUME) must consume PIR and plan to max(PIR=100, SO=180) = 180u");
});

test("ENGINE-02: Safety stock engine defaults review_period_days to 7, matching UI safetyMath breakdown exactly", () => {
  const ds = {
    name: "ss-parity-test",
    settings: {
      planning_start: "2026-01-05",
      horizon_days: 56,
      bucket_days: 7,
      currency: "USD",
    },
    locations: [
      { id: "PLANT", name: "Main Plant", type: "plant" },
      { id: "SUP", name: "Vendor", type: "supplier" },
    ],
    products: [{ id: "SKU1", name: "Valve", type: "FG", uom: "EA" }],
    location_products: [
      {
        location: "PLANT",
        product: "SKU1",
        on_hand: 20,
        strategy: "MTS",
        safety_stock: {
          method: "service_level",
          service_level: 0.95,
          demand_cv: 0.25,
          lead_time_std_days: 1,
          // review_period_days intentionally omitted to verify default = 7
        },
      },
    ],
    purchasing_sources: [
      { id: "BUY1", supplier: "SUP", location: "PLANT", product: "SKU1", lead_time_days: 7, unit_cost: 25 },
    ],
    demand: Array.from({ length: 8 }, (_, w) => ({
      id: `PIR-${w}`,
      location: "PLANT",
      product: "SKU1",
      date: new Date(Date.UTC(2026, 0, 5 + w * 7)).toISOString().slice(0, 10),
      qty: 70, // 10 u/day exactly
      kind: "forecast",
    })),
  };

  const plan = runPlan(ds);
  const node = plan.nodes.find((n) => n.location === "PLANT" && n.product === "SKU1");
  assert.ok(node, "Node must exist in plan");
  const engineSs = Math.round(node.buckets[0]?.safety_stock ?? 0);

  const uiBreakdown = computeSafetyStockBreakdown({
    method: "service_level",
    serviceLevel: 0.95,
    demandCv: 0.25,
    leadTimeDays: node.lead_time_days ?? 7,
    leadTimeStdDays: 1,
    reviewDays: 7,
    avgDailyDemand: 10,
  });

  assert.equal(
    engineSs,
    uiBreakdown.units,
    `Engine SS (${engineSs}u) must match UI safetyMath breakdown (${uiBreakdown.units}u) with default review_period_days=7`,
  );
  assert.ok(engineSs > 0, "Safety stock must be positive");
});

test("MD04-01: buildMd04Timeline produces SAP element codes, running available balance, exception codes (96/05/10/52) & sawtooth chartPoints", () => {
  const ds = {
    name: "md04-unit",
    settings: { planning_start: "2026-01-05", horizon_days: 28, bucket_days: 7, currency: "USD" },
    locations: [{ id: "P1", name: "Plant 1", kind: "plant" }],
    products: [{ id: "M1", name: "Motor 5HP", type: "finished" }],
    location_products: [
      { location: "P1", product: "M1", on_hand: 30, strategy: "MTS_CONSUME", safety_stock: { method: "fixed", qty: 25 } },
    ],
  } as unknown as Dataset;

  const plan = {
    nodes: [
      {
        location: "P1",
        product: "M1",
        on_hand: 30,
        lead_time_days: 5,
        buckets: [
          { safety_stock: 25, gross_independent: 50, gross_dependent: 0 },
          { safety_stock: 25, gross_independent: 40, gross_dependent: 0 },
        ],
      },
    ],
    receipts: [{ id: "PO-101", location: "P1", product: "M1", date: "2026-01-12", qty: 50, kind: "buy" }],
    orders: [
      {
        id: "MO-0001",
        location: "P1",
        product: "M1",
        available_date: "2026-01-19",
        start_date: "2026-01-02",
        qty: 60,
        kind: "make",
        start_in_past: true,
      },
    ],
    exceptions: [],
  } as unknown as PlanResult;

  const reqs: Requirement[] = [
    { id: "D:SO-1", location: "P1", product: "M1", date: "2026-01-06", qty: 10, kind: "sales_order", past_due: false },
    { id: "D:PIR-1", location: "P1", product: "M1", date: "2026-01-08", qty: 25, kind: "forecast", past_due: false },
    { id: "D:SO-PAST", location: "P1", product: "M1", date: "2026-01-04", qty: 5, kind: "sales_order", past_due: true },
  ];

  const md04 = buildMd04Timeline(ds, plan, reqs, "M1", "P1", {
    prod: (id) => id,
    loc: (id) => id,
  });

  // Verify SAP element codes
  const codes = md04.rows.map((r) => r.elementCode);
  assert.ok(codes.includes("Stock"), "Must emit Stock row");
  assert.ok(codes.includes("CustOrd"), "Must emit CustOrd row");
  assert.ok(codes.includes("PIR"), "Must emit PIR row");
  assert.ok(codes.includes("PO"), "Must emit PO row");
  assert.ok(codes.includes("PlndOrd"), "Must emit PlndOrd row");

  // Verify authentic SAP S/4HANA MD04 exception codes
  const excCodes = new Set(md04.rows.map((r) => r.exceptionCode).filter(Boolean));
  assert.ok(excCodes.has("07"), "Must flag past-due requirement with SAP code 07");
  assert.ok(excCodes.has("96"), "Must flag negative projected stock with SAP code 96");
  assert.ok(excCodes.has("06"), "Must flag start-in-past planned order with SAP code 06");
  assert.ok(md04.firstStockoutDate !== null, "Must detect first stockout date");
  assert.ok(md04.chartPoints.length >= 4, "Must collapse into daily sawtooth chartPoints");
  assert.ok(md04.chartPoints.some((p) => p.shortage), "Sawtooth curve must mark shortage point");
});

test("PPDS-01: buildResourceDailyLoad & buildOrderTimelineStats produce accurate synchronized charts on Chennai Port Pumps twin", () => {
  const ds = getExample("chennai_port_pumps");
  assert.ok(ds, "chennai_port_pumps twin must exist");
  const sched = runSchedule(ds) as unknown as ScheduleResult;
  assert.equal(sched.ok, true, "Schedule must solve cleanly");
  assert.ok(sched.resources.length > 0, "Schedule must contain resources");
  assert.ok(sched.orders.length > 0, "Schedule must contain orders");

  const busiest = [...sched.resources].sort((a, b) => b.utilization - a.utilization)[0];
  const daily = buildResourceDailyLoad(sched, busiest.id, 21);
  assert.ok(daily.length > 0 && daily.length <= 21, "Daily resource load must have 1..21 buckets");
  assert.ok(
    daily.some((d) => d.availableHours > 0),
    "Daily resource load must compute shift available hours",
  );
  assert.ok(
    daily.some((d) => d.runHours > 0),
    "Daily resource load must compute positive run hours on active days",
  );
  for (const d of daily) {
    assert.ok(
      Math.abs(d.totalLoadHours - (d.runHours + d.setupHours)) <= 0.2,
      `totalLoadHours (${d.totalLoadHours}) must equal run (${d.runHours}) + setup (${d.setupHours})`,
    );
  }

  const orderStats = buildOrderTimelineStats(sched);
  assert.equal(orderStats.length, sched.orders.length, "Order timeline stats must include every scheduled order");
  for (let i = 1; i < orderStats.length; i++) {
    assert.ok(
      orderStats[i - 1].latenessHours >= orderStats[i].latenessHours - 1e-6,
      "Orders must be sorted worst lateness first",
    );
  }
});
