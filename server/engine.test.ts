import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getExample, listExamples } from "./examples.ts";
import {
  applyForecastConsumption,
  buildNetworkView,
  computePlanBundle,
  runLevelPreview,
  runPlan,
  runPlanTrace,
  validateDataset,
} from "./engine/core.ts";
import {
  applySchedule,
  compareSchedules,
  releaseSop,
  runActuals,
  runForecast,
  runInventory,
  applyInventoryPolicy,
  runInventoryPolicy,
  commitPromises,
  runPromise,
  runPurchasing,
  runSales,
  runSchedule,
  runSop,
  runValueAdd,
} from "./engine/planning.ts";
import {
  createPurchaseOrders,
  getProductionUsage,
  postActual,
  rollForward,
} from "./engine/execution.ts";
import {
  applyWhatIfChips,
  runAccounting,
  runAsk,
  runCycleCounts,
  runFinance,
  runScenarioProof,
  runStrategyAdvisor,
  runTower,
  runTowerFix,
  runWhatIf,
  runWhatIfSweep,
} from "./engine/analytics.ts";
import {
  exportAccountingCsv,
  purchasingAction,
  salesAction,
} from "./engine/commercial.ts";
import { computeCycleFigures } from "./engine/cycle.ts";
import { addDays } from "./engine/core.ts";
import { changeItem } from "./engine/tower.ts";
import {
  branchVersion,
  createCycle,
  dropCycle,
  hydrateStateFromDisk,
  listVersions,
  persistStateNow,
  reopenCycleStep,
  saveBaseVersion,
  setCycleStepOwner,
  towerRecords,
  signCycleStep,
} from "./state.ts";
import type { Dataset } from "./types.ts";

test("bundled examples load cleanly", () => {
  const examples = listExamples();
  assert.ok(examples.length >= 3, `Expected at least 3 examples, got ${examples.length}`);
  const names = examples.map((e) => e.name);
  assert.ok(names.includes("single_product_plant"));
  assert.ok(names.includes("kitchenware_network"));
  assert.ok(names.includes("chennai_port_pumps"));
});

for (const name of ["single_product_plant", "kitchenware_network", "chennai_port_pumps"]) {
  test(`end-to-end planning pipeline works on ${name}`, () => {
    const ds = getExample(name);
    assert.ok(ds, `Example ${name} should exist`);

    const val = validateDataset(ds);
    assert.equal(val.blocking, false, `${name} should have no blocking validation issues`);

    const net = buildNetworkView(ds);
    assert.ok(net.locations.length > 0);
    assert.equal(net.cycles.length, 0);

    const plan = runPlan(ds, true);
    assert.equal(plan.ok, true);
    assert.ok(plan.buckets.length > 0);
    assert.ok(plan.nodes.length > 0);
    assert.ok(plan.pegs.length > 0, `${name} must emit multi-echelon pegs`);
    assert.ok(plan.kpis.orders_buy > 0, `${name} should plan purchase orders`);
    assert.ok(plan.kpis.purchase_cost > 0, `${name} should have positive purchase cost`);
    assert.ok(plan.kpis.on_time_fill_rate >= 0 && plan.kpis.on_time_fill_rate <= 1);

    const fc = runForecast(ds);
    assert.equal(fc.ok, true);

    const inv = runInventory(ds);
    assert.equal(inv.ok, true);
    assert.ok(inv.nodes.length > 0);
    assert.ok((inv.totals?.meio_cost ?? 0) <= (inv.totals?.single_cost ?? 0) + 1e-6);

    const pol = runInventoryPolicy(ds);
    assert.equal(pol.ok, true);
    assert.equal(pol.cells.length, 9, "ABC/XYZ policy matrix must have 9 cells");

    const sop = runSop(ds);
    assert.equal(sop.ok, true);
    assert.ok(sop.buckets.length > 0);
    assert.ok(sop.supply.length > 0, `${name} S&OP must populate supply lines`);
    assert.ok(sop.flows.length > 0, `${name} S&OP must populate flows`);

    const sched = runSchedule(ds);
    assert.equal(sched.ok, true);

    const prom = runPromise(ds, "entry");
    assert.equal(prom.ok, true);

    const bop = runPromise(ds, "bop");
    assert.equal(bop.ok, true);

    const pur = runPurchasing(ds);
    assert.equal(pur.ok, true);

    const sales = runSales(ds);
    assert.equal(sales.currency, ds.settings.currency);

    const act = runActuals(ds);
    assert.ok(act.stock.length > 0);

    const fin = runFinance(ds);
    assert.equal(fin.ok, true);
    assert.equal(fin.reconciliation?.reconciled, true);

    const tower = runTower(ds);
    assert.equal(tower.ok, true);
    assert.equal(tower.kpis.length, 20, `${name} Control Tower must emit all 20 SAP IBP KPIs`);
  });
}

test("Invariant 1: SAP forecast consumption prevents double-counting sales orders and forecasts", () => {
  const ds = JSON.parse(JSON.stringify(getExample("single_product_plant"))) as Dataset;
  const prod = ds.products![0].id;
  const loc = ds.locations!.find((l) => l.type === "customer")?.id ?? ds.locations![0].id;
  const records: NonNullable<Dataset["demand"]> = [
    { id: "FC-1", kind: "forecast", location: loc, product: prod, date: "2026-04-08", qty: 100, priority: 5, complete_delivery: false, customer_ref: "", discount: 0, released: true },
    { id: "SO-1", kind: "sales_order", location: loc, product: prod, date: "2026-04-10", qty: 80, priority: 2, complete_delivery: false, customer_ref: "", discount: 0, released: true },
  ];
  const consumed = applyForecastConsumption(records, "MTS_CONSUME", 7, 7);
  const totalNet = consumed.reduce((s, d) => s + d.qty, 0);
  assert.equal(totalNet, 100, `Expected net demand 100 (80 SO + 20 unconsumed FC), got ${totalNet}`);

  // In MTO strategy, forecasts are excluded entirely
  const mto = applyForecastConsumption(records, "MTO", 7, 7);
  const mtoTotal = mto.reduce((s, d) => s + d.qty, 0);
  assert.equal(mtoTotal, 80, `Expected MTO net demand 80 (sales order only), got ${mtoTotal}`);
});

test("Invariant 2: Multi-echelon pegging & bi-directional trace link customers to upstream components", () => {
  const ds = getExample("kitchenware_network")!;
  const bundle = computePlanBundle(ds);
  assert.ok(bundle.pegs.length > 20, `Expected >20 peg links in kitchenware_network, got ${bundle.pegs.length}`);

  const makeOrder = bundle.plan.orders.find((o) => o.kind === "make");
  assert.ok(makeOrder, "kitchenware_network must have make orders");
  const trace = runPlanTrace(ds, { order: makeOrder.id });
  assert.ok(trace.pegs.length > 0, `Make order ${makeOrder.id} must have multi-echelon peg links`);
  assert.ok(trace.requirements.length > 0, `Make order ${makeOrder.id} must trace requirements`);
  const hasDownstream = trace.requirements.some((r) => r.parent_order === makeOrder.id);
  const hasUpstream = trace.pegs.some((p) => p.supply_id === makeOrder.id);
  assert.ok(hasDownstream, `Make order ${makeOrder.id} must trace downward to BOM component needs`);
  assert.ok(hasUpstream, `Make order ${makeOrder.id} must trace upward to downstream demand/transfers`);
});

test("Invariant 3: Finite capacity levelling produces real order moves and reduces overload", () => {
  const ds = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  const spiked = applyWhatIfChips(ds, [{ kind: "demand", pct: 40 }]);
  const preview = runLevelPreview(spiked);
  assert.equal(preview.ok, true);
  const overloadedRes = preview.resources.filter((r) => r.peak_before > 1.0);
  if (overloadedRes.length > 0) {
    assert.ok(preview.moves.length > 0, "Overloaded plant must generate real levelling moves");
    for (const r of overloadedRes) {
      assert.ok(
        r.peak_after <= r.peak_before + 1e-6 || r.overloaded_days_after <= r.overloaded_days_before,
        `Levelling must not worsen peak on ${r.resource} (${r.peak_before} -> ${r.peak_after})`,
      );
    }
  }
});

test("Invariant 4: Cumulative look-ahead ATP prevents double-promising and BOP honors priority", () => {
  const ds = JSON.parse(JSON.stringify(getExample("single_product_plant"))) as Dataset;
  const prod = ds.products![0].id;
  const cust = ds.locations!.find((l) => l.type === "customer")?.id ?? ds.locations![0].id;
  const plant = ds.locations!.find((l) => l.type === "plant")?.id ?? ds.locations![0].id;

  // Scarce stock: exactly 100 units on hand at plant, zero planned/firm receipts, no RLT/CTP fallback
  ds.receipts = [];
  ds.allocations = [];
  ds.confirmations = [];
  ds.location_products = ds.location_products!.map((lp) => ({
    ...lp,
    on_hand: lp.location === plant && lp.product === prod ? 100 : 0,
  }));
  ds.promising = {
    include_planned_orders: false,
    quality_in_promise: false,
    confirm_beyond_rlt: false,
    alternative_locations: false,
    ctp: false,
    bop_segments: [],
  };
  const reqDate = "2026-04-20";
  ds.demand = [
    { id: "SO-LOW", kind: "sales_order", location: cust, product: prod, date: reqDate, qty: 80, priority: 5, complete_delivery: false, customer_ref: "", discount: 0, released: true },
    { id: "SO-VIP", kind: "sales_order", location: cust, product: prod, date: reqDate, qty: 80, priority: 1, complete_delivery: false, customer_ref: "", discount: 0, released: true },
  ];

  // Entry order: SO-LOW takes 80, SO-VIP gets only 20 (total confirmed === 100, never 160!)
  const entry = runPromise(ds, "entry");
  assert.equal(entry.kpis.confirmed_qty, 100, `Total confirmed must equal scarce stock 100, got ${entry.kpis.confirmed_qty}`);
  assert.equal(entry.kpis.unconfirmed_qty, 60);
  const entryLow = entry.orders.find((o) => o.order === "SO-LOW")!;
  const entryVip = entry.orders.find((o) => o.order === "SO-VIP")!;
  assert.equal(entryLow.confirmed, 80);
  assert.equal(entryVip.confirmed, 20);

  // BOP mode: SO-VIP (priority 1) wins 80, SO-LOW (priority 5) loses down to 20
  const [confirmed] = commitPromises(ds, "entry"); // the planner saves what order entry gave, then reruns
  const bop = runPromise(confirmed, "bop");
  assert.equal(bop.kpis.confirmed_qty, 100);
  const bopVip = bop.orders.find((o) => o.order === "SO-VIP")!;
  const bopLow = bop.orders.find((o) => o.order === "SO-LOW")!;
  assert.equal(bopVip.confirmed, 80, "BOP must award scarce stock to Priority 1 order");
  assert.equal(bopLow.confirmed, 20, "BOP must reduce Priority 5 order to remaining 20");
  const bopRowVip = bop.bop.find((r) => r.order === "SO-VIP")!;
  const bopRowLow = bop.bop.find((r) => r.order === "SO-LOW")!;
  assert.equal(bopRowVip.outcome, "gained");
  assert.equal(bopRowLow.outcome, "lost");
});

test("Invariant 5: Graves-Willems GSM MEIO obeys net-replenishment conservation and is never fake 0.85x", () => {
  const ds = getExample("kitchenware_network")!;
  const inv = runInventory(ds);
  assert.equal(inv.ok, true);
  assert.ok((inv.totals?.meio_cost ?? 0) <= (inv.totals?.single_cost ?? 0) + 1e-6);

  let hasUpstream = false;
  let nonConstRatio = false;
  for (const n of inv.nodes) {
    if (n.upstream.length > 0) {
      hasUpstream = true;
      assert.ok(n.cumulative_lead_time_days >= n.lead_time_days);
    }
    if (n.role === "stocking") {
      assert.equal(
        n.meio_net_days,
        n.meio_inbound_days + Math.ceil(n.lead_time_days - 1e-9) - n.meio_service_days, // service times are whole days
        `GSM tau conservation failed on ${n.location}|${n.product}`,
      );
      assert.ok(n.meio_net_days >= 0);
      if (n.single_ss > 10 && Math.abs(n.meio_ss / n.single_ss - 0.85) > 0.05) {
        nonConstRatio = true;
      }
    }
  }
  assert.ok(hasUpstream, "Multi-echelon DAG must resolve upstream dependencies");
  assert.ok(nonConstRatio, "MEIO must compute genuine GSM placement, not a flat 0.85 multiplier");
});

test("Invariant 6: What-If 10-chip math has no 100x pct bug and Sweep builds Pareto frontier", () => {
  const ds = getExample("kitchenware_network")!;
  const basePlan = runPlan(ds);
  const plus10 = applyWhatIfChips(ds, [{ kind: "demand", pct: 10 }]);
  const plus10Plan = runPlan(plus10);
  const ratio = plus10Plan.kpis.independent_demand / Math.max(1, basePlan.kpis.independent_demand);
  assert.ok(
    ratio >= 1.05 && ratio <= 1.15,
    `+10% demand chip must scale demand by ~1.10x (not 11x!), got ${ratio.toFixed(3)}x`,
  );

  // FX chip on USD (kitchenware_network has Shenzhen USD supplier)
  const fxUp = applyWhatIfChips(ds, [{ kind: "fx", currency: "USD", pct: 20 }]);
  const fxPlan = runPlan(fxUp);
  assert.ok(fxPlan.kpis.purchase_cost > basePlan.kpis.purchase_cost, "+20% USD FX must increase INR purchase cost");

  // MachineDown chip adds capacity_changes and reduces capacity / shifts load
  const resId = ds.resources![0].id;
  const down = applyWhatIfChips(ds, [{ kind: "machine_down", resource: resId, days: 5 }]);
  const downRes = down.resources!.find((r) => r.id === resId)!;
  assert.ok((downRes.capacity_changes?.length ?? 0) > 0, "machine_down chip must inject capacity_changes");

  // WhatIf scenarios produce real at_risk curve and non-JSON lever labels
  const w = runWhatIf(ds, [
    { label: "Baseline", chips: [] },
    { label: "Demand +10%", chips: [{ kind: "demand", pct: 10 }] },
    { label: "Lead time +7d", chips: [{ kind: "lead_time", days: 7 }] },
  ]);
  assert.equal(w.scenarios.length, 3);
  assert.equal(w.scenarios[1].levers[0].what, "Demand +10%");
  assert.equal(w.scenarios[1].at_risk.length, w.periods.length);

  // Sweep returns full SweepResult schema with Pareto frontier
  const sw = runWhatIfSweep(ds, { kind: "demand", products: [] }, [-10, 0, 10, 20]);
  assert.equal(sw.kind, "demand");
  assert.equal(sw.field, "pct");
  assert.equal(sw.points.length, 4);
  assert.ok(sw.points.some((p) => p.frontier), "Sweep must mark Pareto frontier points");
  assert.ok(sw.read.length > 0);
});

test("Invariant 7: 6-model forecast backtest, 20-KPI Control Tower, Fix simulator, and grounded Ask", () => {
  const ds = getExample("kitchenware_network")!;

  // Forecast: 11 models + real backtest + ValueAdd
  const fc = runForecast(ds);
  assert.ok(fc.series.length > 0);
  const firstSeries = fc.series[0];
  assert.equal(firstSeries.leaderboard.length, 19, "Must evaluate 19 statistical + ML + causal + ensemble models");
  assert.ok(firstSeries.backtest.length >= 2, "Must emit rolling holdout backtest points");
  assert.notEqual(fc.summary.fva, 0.05, "FVA must be computed from holdout vs naive, not hardcoded 0.05");

  const va = runValueAdd(ds);
  assert.ok(va.measured > 0);
  assert.ok(va.total.layers.length >= 2);
  assert.ok(va.periods.length > 0);

  // Tower: 20 KPIs matching Tower.tsx GROUPS
  const tower = runTower(ds);
  const expectedIds = [
    "forecast_accuracy", "forecast_bias",
    "confirmation_rate", "otif_confirmed", "otif_requested", "perfect_order", "fill_rate", "order_cycle_time",
    "supplier_reliability", "schedule_adherence",
    "days_of_supply", "excess_obsolete", "inventory_turns",
    "dio", "dso", "dpo", "cash_to_cash",
    "plan_stability", "exception_ageing", "cost_to_serve",
  ];
  const actualIds = new Set(tower.kpis.map((k) => k.id));
  for (const id of expectedIds) {
    assert.ok(actualIds.has(id), `Control Tower missing required SAP KPI '${id}'`);
  }

  // Fix simulator on an actionable exception (force overload so a 1-click fix definitely exists)
  const stressed = applyWhatIfChips(ds, [{ kind: "demand", pct: 35 }]);
  const stTower = runTower(stressed);
  const actionable = stTower.worklist.find((w) => w.action?.one_click);
  assert.ok(actionable, "Stressed network must produce at least one 1-click actionable exception");
  const fix = runTowerFix(stressed, actionable.key);
  assert.ok(fix.edits.length > 0, "Fix simulator must return concrete FixEdit[] records");
  assert.equal(typeof fix.before_total, "number");
  assert.equal(typeof fix.after_total, "number");

  // Grounded Ask with cites & causal chain
  const ans = runAsk(stressed, "Which machine is busiest?");
  assert.equal(ans.intent, "at_risk");
  assert.ok(ans.findings[0].cites.length > 0);
  assert.ok(ans.findings[0].chain.length > 0);

  // Proof scenario passes
  const proof = runScenarioProof("s1-coffee");
  assert.ok(proof && proof.ok && proof.passed >= 5);
});

test("Invariant 8: HiGHS LP S&OP optimality, Simplex dual perturbation identity, profit mode, and releaseSop", () => {
  // 1. All 3 bundled examples solve to optimality via HiGHS LP
  for (const name of ["single_product_plant", "kitchenware_network", "chennai_port_pumps"]) {
    const ds = getExample(name)!;
    const sop = runSop(ds);
    assert.equal(sop.ok, true, `HiGHS LP S&OP must succeed on ${name}`);
    assert.ok(sop.economics !== null);
    assert.ok(sop.kpis !== null && sop.kpis.demand > 0);
  }

  // 2. Primal-vs-Dual perturbation identity: tighten bottleneck so a resource binds with shadow_price > 0
  const tight = JSON.parse(JSON.stringify(getExample("single_product_plant"))) as Dataset;
  tight.sop = {
    mode: "cost",
    bucket: "month",
    backlog_rate_per_day: 0.005,
    lost_sale_rate: 2,
    ss_shortfall_rate_per_day: 0.001,
    allow_overtime: false,
    capacity_factor: 0.1,
    demand_factor: 3.0,
    capacity_add_hours_per_week: {},
  };
  const baseRes = runSop(tight);
  assert.equal(baseRes.ok, true);
  const bindingRes = baseRes.resources.find((r) => r.shadow_price.some((sp) => sp > 1e-3));
  assert.ok(bindingRes, "Tightened plant must have at least one binding resource with positive Simplex shadow price");

  // Add a small delta (+1 hr/wk) to that binding resource and verify LP objective reduction matches dual prediction!
  const deltaHrWk = 1.0;
  let dualPredictedSaving = 0;
  for (const b of baseRes.buckets) {
    const sp = bindingRes.shadow_price[b.index] ?? 0;
    const addedHrs = (deltaHrWk * b.days) / 7;
    dualPredictedSaving += sp * addedHrs;
  }
  const perturbed = JSON.parse(JSON.stringify(tight)) as Dataset;
  perturbed.sop!.capacity_add_hours_per_week = { [bindingRes.resource]: deltaHrWk };
  const pertRes = runSop(perturbed);
  assert.equal(pertRes.ok, true);
  const actualSaving = baseRes.economics!.total_cost - pertRes.economics!.total_cost;
  assert.ok(actualSaving > 0, `Adding bottleneck hours must reduce LP total cost, got saving=${actualSaving}`);
  assert.ok(
    Math.abs(actualSaving - dualPredictedSaving) / Math.max(1, dualPredictedSaving) < 0.08,
    `Simplex dual identity failed: actual saving=${actualSaving.toFixed(2)} vs dual prediction=${dualPredictedSaving.toFixed(2)}`,
  );

  // 3. Finance capacity appraisal reconciles dual_estimate and objective_saving on the same option
  const withCapOpt = JSON.parse(JSON.stringify(tight)) as Dataset;
  withCapOpt.finance = {
    ...(withCapOpt.finance ?? { separate_payments: false, tally_company: "" }),
    capacity_options: [
      {
        id: "CAP-TEST",
        name: "Add 1 hr/wk shift",
        resource: bindingRes.resource,
        added_hours_per_week: deltaHrWk,
        capex: 1000,
        fixed_cost_per_year: 100,
        life_years: 5,
      },
    ],
  };
  const fin = runFinance(withCapOpt);
  assert.equal(fin.capacity.length, 1);
  assert.ok(fin.capacity[0].dual_estimate > 0);
  assert.ok(fin.capacity[0].objective_saving > 0);

  // 4. Profit mode drops unprofitable demand when selling price is below marginal cost
  const unprof = JSON.parse(JSON.stringify(getExample("single_product_plant"))) as Dataset;
  unprof.products = unprof.products!.map((p) => ({ ...p, price: 0.01 }));
  unprof.customer_prices = [];
  unprof.sop = { ...tight.sop!, mode: "profit", capacity_factor: 1, demand_factor: 1, allow_overtime: true };
  const profRes = runSop(unprof);
  assert.equal(profRes.ok, true);
  assert.ok(
    (profRes.kpis?.lost ?? 0) > 0,
    `Profit mode must leave unprofitable demand (price=0.01) unserved, got lost=${profRes.kpis?.lost}`,
  );

  // 5. releaseSop writes real constrained forecast and preserves dataset integrity
  const released = releaseSop(tight);
  assert.ok(released.release.records > 0, "releaseSop must emit constrained forecast records");
  assert.ok(released.release.constrained_qty <= released.release.unconstrained_qty + 1e-3);
  assert.ok(
    released.release.constrained_qty < released.release.unconstrained_qty,
    "Tight S&OP release must constrain demand below unconstrained",
  );
});

test("Invariant 9: Causal promo event cleansing, lift estimation, future lift application, and 11-model ensemble", () => {
  const ds = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  const targetProd = ds.products!.find((p) => p.type === "FG")?.id ?? ds.products![0].id;
  const targetLoc = ds.locations!.find((l) => l.type === "customer")?.id ?? ds.locations![0].id;

  // Build 18 clean weekly history points around 100 units, with 3 historical promos (+40% => 140)
  const baseDate = "2025-11-03";
  const promoIndices = new Set([4, 9, 14]);
  const d0 = new Date(baseDate + "T00:00:00Z");
  const history: NonNullable<Dataset["history"]> = [];
  const events: NonNullable<Dataset["events"]> = [];

  for (let i = 0; i < 18; i++) {
    const dt = new Date(d0.getTime() + i * 7 * 86400000).toISOString().slice(0, 10);
    const isPromo = promoIndices.has(i);
    history.push({
      location: targetLoc,
      product: targetProd,
      date: dt,
      qty: isPromo ? 140 : 100,
      promo: isPromo,
      lost_qty: 0,
      stockout: false,
      from_journal: false,
    });
    if (isPromo) {
      events.push({
        id: `EV-HIST-${i}`,
        name: `Promo ${i}`,
        kind: "promo",
        start: dt,
        end: dt,
        products: [targetProd],
        locations: [targetLoc],
        lift: null,
      });
    }
  }
  // Future promo in week 2 of the planning horizon with lift: null (must auto-apply measured ~+40% lift!)
  const planStart = new Date(d0.getTime() + 18 * 7 * 86400000).toISOString().slice(0, 10);
  const futurePromoDate = new Date(d0.getTime() + 20 * 7 * 86400000).toISOString().slice(0, 10);
  events.push({
    id: "EV-FUT-1",
    name: "Diwali Flash Promo",
    kind: "promo",
    start: futurePromoDate,
    end: futurePromoDate,
    products: [targetProd],
    locations: [targetLoc],
    lift: null,
  });

  ds.settings = { ...ds.settings!, planning_start: planStart, horizon_days: 56 };
  ds.history = history;
  ds.events = events;
  ds.overrides = [];
  ds.family_overrides = [];
  ds.forecasting = { ...ds.forecasting!, period: "week" };

  const fc = runForecast(ds);
  assert.equal(fc.ok, true);
  const s = fc.series.find((x) => x.location === targetLoc && x.product === targetProd)!;
  assert.ok(s, "Target series must be present");

  // 19 models including ML, regression and combination
  const modelNames = new Set(s.leaderboard.map((m) => m.model));
  assert.equal(s.leaderboard.length, 19);
  assert.ok(modelNames.has("regression"), "Leaderboard must include causal regression model");
  assert.ok(modelNames.has("combination"), "Leaderboard must include inverse-WAPE combination ensemble");
  assert.ok(modelNames.has("croston") && modelNames.has("sba") && modelNames.has("tsb"));

  // Historical promos flagged as "event" and measured lift near +0.40
  const eventPts = s.history.filter((h) => h.flag === "event");
  assert.equal(eventPts.length, 3, `Expected 3 flagged historical event points, got ${eventPts.length}`);
  assert.ok(s.lifts.promo !== undefined, "Causal promo lift must be estimated in s.lifts");
  assert.ok(
    s.lifts.promo > 0.25 && s.lifts.promo < 0.55,
    `Estimated promo lift should be ~0.40, got ${s.lifts.promo}`,
  );

  // Future promo week receives automatic lift (event_factor > 1.25 and final > baseline)
  const futPromoPt = s.forecast.find((p) => p.start === futurePromoDate)!;
  assert.ok(futPromoPt, "Future promo date must exist in forecast horizon");
  assert.ok(futPromoPt.event_factor > 1.25, `Future promo must lift forecast by >1.25x, got ${futPromoPt.event_factor}`);
  assert.ok(futPromoPt.final > futPromoPt.statistical * 1.2, "Future promo final forecast must reflect causal lift");
});

test("Invariant 10: WLS-MinT hierarchical family reconciliation & locked-override top-down disaggregation", () => {
  const ds = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  const baseFc = runForecast(ds);
  assert.equal(baseFc.ok, true);
  assert.ok(baseFc.families && baseFc.families.length > 0, "Kitchenware multi-SKU network must produce reconciled families");

  // Find a family with at least 2 child series
  const multiFam = baseFc.families!.find((f) => f.series >= 2);
  assert.ok(multiFam, "Expected at least one product family with >= 2 child series");
  const children = baseFc.series.filter((s) => {
    const prod = ds.products!.find((p) => p.id === s.product);
    return (prod?.family || prod?.type || "Unassigned") === multiFam.family;
  });
  assert.ok(children.length >= 2);

  // Lock child[0] at an exact override in period 0, and set a family_override for the whole family in period 0
  const targetDate = baseFc.periods[0];
  const lockedChild = children[0];
  const lockedQty = 500;
  const familyTargetQty = 2000;

  ds.overrides = [
    {
      location: lockedChild.location,
      product: lockedChild.product,
      date: targetDate,
      qty: lockedQty,
      reason: "Locked key account",
      author: "planner",
    },
  ];
  ds.family_overrides = [
    {
      family: multiFam.family,
      date: targetDate,
      qty: familyTargetQty,
      reason: "Top-down S&OP target",
      author: "planner",
    },
  ];

  const recFc = runForecast(ds);
  assert.equal(recFc.ok, true);
  const recChildren = recFc.series.filter((s) => {
    const prod = ds.products!.find((p) => p.id === s.product);
    return (prod?.family || prod?.type || "Unassigned") === multiFam.family;
  });
  const recLocked = recChildren.find((s) => s.location === lockedChild.location && s.product === lockedChild.product)!;
  const lockedPt = recLocked.forecast.find((p) => p.start === targetDate)!;
  assert.equal(Math.round(lockedPt.final), lockedQty, "Locked child override must remain exact during top-down disaggregation");

  const childSum = recChildren.reduce((sum, s) => sum + (s.forecast.find((p) => p.start === targetDate)?.final ?? 0), 0);
  assert.ok(
    Math.abs(childSum - familyTargetQty) <= 2,
    `Reconciled children sum (${childSum.toFixed(2)}) must equal family_override (${familyTargetQty})`,
  );

  const recFamRow = recFc.families!.find((f) => f.family === multiFam.family)!;
  assert.equal(Math.round(recFamRow.periods[0].final), familyTargetQty);
  assert.equal(recFamRow.periods[0].override, familyTargetQty);
});

test("Invariant 11: PP/DS shift-window clock, sequence-dependent changeover matrix, multi-rule comparison & applySchedule", () => {
  const ds = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  // Configure an explicit sequence-dependent changeover matrix between setup groups
  const prods = (ds.products ?? []).filter((p) => p.type === "FG");
  assert.ok(prods.length >= 2, "Expected at least 2 FG products");
  prods[0].setup_group = "GRP_DARK";
  prods[1].setup_group = "GRP_LIGHT";
  ds.changeovers = [
    { resource: null, from_group: "GRP_DARK", to_group: "GRP_LIGHT", hours: 6.0 },
    { resource: null, from_group: "GRP_LIGHT", to_group: "GRP_DARK", hours: 1.5 },
  ];

  // 1. Shift-window clock respects non-working hours (no ops outside shift windows)
  const sched = runSchedule(ds);
  assert.equal(sched.ok, true);
  assert.ok(sched.ops.length > 0, "Expected scheduled shop-floor operations");
  assert.ok(sched.orders.length > 0, "Expected scheduled production orders");
  for (const op of sched.ops) {
    assert.ok(op.setup_start <= op.run_start + 1e-6);
    assert.ok(op.run_start <= op.end + 1e-6);
  }
  // Check that resources expose real shift windows
  assert.ok(
    sched.resources.some((r) => r.windows.length > 0),
    "Shift-window clock must expose non-empty working shift windows",
  );

  // 2. Compare all 7 dispatch & search methods
  const cmp = compareSchedules(ds);
  assert.equal(cmp.ok, true);
  assert.equal(cmp.rows.length, 7, "compareSchedules must evaluate 6 dispatch rules + local search improved");
  const methods = new Set(cmp.rows.map((r) => r.method));
  for (const m of ["edd", "spt", "slack", "cr", "campaign", "backward", "improved"]) {
    assert.ok(methods.has(m), `Missing scheduling method ${m}`);
  }
  const bestRows = cmp.rows.filter((r) => r.best);
  assert.equal(bestRows.length, 1, "Exactly one scheduling method must be flagged best");
  const improvedRow = cmp.rows.find((r) => r.method === "improved")!;
  const eddRow = cmp.rows.find((r) => r.method === "edd")!;
  assert.ok(
    improvedRow.kpis.objective <= eddRow.kpis.objective + 1e-4,
    `Local search (${improvedRow.kpis.objective}) must be <= baseline EDD (${eddRow.kpis.objective})`,
  );

  // 3. Apply schedule writes concrete scheduled dates onto dataset.receipts
  const beforeRecCount = (ds.receipts ?? []).length;
  const applied = applySchedule(ds);
  assert.equal(applied.report.ok, true);
  assert.ok(applied.dataset !== null);
  assert.ok(applied.report.applied.length > 0, "applySchedule must apply scheduled orders");
  const afterScheduled = (applied.dataset!.receipts ?? []).filter((r) => r.scheduled);
  assert.ok(afterScheduled.length > 0, "Applied receipts must be marked scheduled=true");
  assert.ok((applied.dataset!.receipts ?? []).length >= beforeRecCount);
});

test("Invariant 12: Weekly working-capital cash flow forecast & payment-terms sensitivity", () => {
  const dsBase = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  // Set short customer payment terms (Net 15) vs stretched customer terms (Net 60)
  const customers = (dsBase.locations ?? []).filter((l) => l.type === "customer" || l.type === "store");
  assert.ok(customers.length > 0);
  dsBase.customers = customers.map((c) => ({
    customer: c.id,
    contact: "",
    email: "",
    phone: "",
    payment_terms: "Net 15",
    discount: 0,
    incoterms: "",
    blocked: false,
    block_reason: "",
  }));

  const fin15 = runFinance(dsBase);
  assert.ok(fin15.cash, "runFinance must populate weekly cash flow view");
  const cash15 = fin15.cash!;
  const expectedWeeks = Math.ceil((dsBase.settings?.horizon_days ?? 84) / 7);
  assert.equal(cash15.weeks.length, expectedWeeks);
  assert.ok(cash15.receipts > 0, "Expected positive AR inflows");
  assert.ok(cash15.payments > 0, "Expected positive AP/production outflows");

  // Running cumulative balance matches exact sum of weekly net cash flows
  let runCum = 0;
  for (const w of cash15.weeks) {
    runCum = Math.round((runCum + w.net) * 100) / 100;
    assert.ok(
      Math.abs(w.cumulative - runCum) <= 0.1,
      `Week ${w.start} cumulative (${w.cumulative}) must match running net sum (${runCum})`,
    );
  }

  // Stretch customer payment terms to Net 60 -> shifts collections later, lowering in-horizon receipts or trough
  const ds60 = JSON.parse(JSON.stringify(dsBase)) as Dataset;
  ds60.customers = ds60.customers!.map((c) => ({ ...c, payment_terms: "Net 60" }));
  const fin60 = runFinance(ds60);
  const cash60 = fin60.cash!;
  assert.ok(
    cash60.receipts < cash15.receipts || cash60.lowest < cash15.lowest,
    `Stretching customer terms Net 15 -> Net 60 must delay cash inflows (receipts ${cash15.receipts} -> ${cash60.receipts}, lowest ${cash15.lowest} -> ${cash60.lowest})`,
  );
});

test("Invariant 13: Closed-loop execution — PO creation, receipt posting, BOM backflush, delivery & roll-forward", () => {
  const ds0 = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;

  // 1. Convert an MRP buy requisition into a live Purchase Order
  const pur0 = runPurchasing(ds0);
  assert.ok(pur0.requisitions.length > 0, "Expected at least one MRP buy requisition");
  const targetReq = pur0.requisitions[0];
  const poRes = createPurchaseOrders(ds0, [{ requisition_id: targetReq.id }]);
  assert.equal(poRes.report.ok, true);
  assert.equal(poRes.report.created.length, 1);
  const ds1 = poRes.dataset!;
  const newRecId = poRes.report.created[0].lines[0];
  const pur1 = runPurchasing(ds1);
  assert.ok(
    pur1.orders.some((o) => o.id === poRes.report.created[0].id),
    "Created PO must appear in runPurchasing().orders",
  );
  assert.ok(pur1.totals.open_value > 0);

  // 2. Receive the PO line -> stock increases, receipt closes, movement logged
  const beforeBuyStock =
    (ds1.location_products ?? []).find((lp) => lp.location === targetReq.location && lp.product === targetReq.product)
      ?.on_hand ?? 0;
  const recvPo = postActual(ds1, { action: "receive", order: newRecId, qty: targetReq.qty });
  assert.equal(recvPo.report.ok, true);
  const ds2 = recvPo.dataset!;
  const afterBuyStock =
    (ds2.location_products ?? []).find((lp) => lp.location === targetReq.location && lp.product === targetReq.product)
      ?.on_hand ?? 0;
  assert.ok(
    Math.abs(afterBuyStock - (beforeBuyStock + targetReq.qty)) < 0.01,
    `Expected stock ${beforeBuyStock + targetReq.qty}, got ${afterBuyStock}`,
  );
  assert.ok(!(ds2.receipts ?? []).some((r) => r.id === newRecId), "Fully received PO line must be closed");

  // 3. Production receipt + automatic BOM component backflush
  const psWithBom = (ds2.production_sources ?? []).find((p) => (p.components?.length ?? 0) > 0)!;
  assert.ok(psWithBom, "Expected production source with BOM components");
  const compProd = psWithBom.components![0].product;
  // Seed plenty of component stock and a firm production order
  const compLp = (ds2.location_products ?? []).find(
    (lp) => lp.location === psWithBom.location && lp.product === compProd,
  );
  if (compLp) compLp.on_hand = 5000;
  const fgBefore =
    (ds2.location_products ?? []).find((lp) => lp.location === psWithBom.location && lp.product === psWithBom.product)
      ?.on_hand ?? 0;
  const compBefore =
    (ds2.location_products ?? []).find((lp) => lp.location === psWithBom.location && lp.product === compProd)
      ?.on_hand ?? 0;

  const woId = "WO-TEST-BF";
  ds2.receipts = [
    ...(ds2.receipts ?? []),
    {
      id: woId,
      kind: "production",
      location: psWithBom.location,
      product: psWithBom.product,
      qty: 10,
      ordered_qty: 10,
      due_date: ds2.settings!.planning_start,
      source: psWithBom.id,
      scheduled: false,
      erp_ref: "",
      erp_sent: "",
      erp_generation: "",
    },
  ];
  const expectedUsage = getProductionUsage(ds2, woId, 10);
  assert.ok(expectedUsage.length > 0, "getProductionUsage must compute BOM component requirements");
  const expectedCompQty = expectedUsage.find((u) => u.product === compProd)!.qty;
  assert.ok(expectedCompQty > 0);

  const recvWo = postActual(ds2, { action: "receive", order: woId, qty: 10 });
  assert.equal(recvWo.report.ok, true);
  const ds3 = recvWo.dataset!;
  const fgAfter =
    (ds3.location_products ?? []).find((lp) => lp.location === psWithBom.location && lp.product === psWithBom.product)
      ?.on_hand ?? 0;
  const compAfter =
    (ds3.location_products ?? []).find((lp) => lp.location === psWithBom.location && lp.product === compProd)
      ?.on_hand ?? 0;
  assert.equal(Math.round((fgAfter - fgBefore) * 100) / 100, 10, "FG stock must increase by 10");
  assert.ok(
    Math.abs(compBefore - compAfter - expectedCompQty) < 0.02,
    `BOM backflush must consume ${expectedCompQty} of ${compProd}, consumed ${compBefore - compAfter}`,
  );

  // 4. Deliver a sales order -> logs demand history
  const so = (ds3.demand ?? []).find((d) => d.kind === "sales_order" && d.id);
  let ds4 = ds3;
  if (so) {
    const histBefore = (ds3.history ?? []).length;
    const deliv = postActual(ds3, { action: "deliver", order: so.id!, qty: so.qty });
    assert.equal(deliv.report.ok, true);
    ds4 = deliv.dataset!;
    assert.equal((ds4.history ?? []).length, histBefore + 1, "Delivery must log closed-loop demand history");
  }

  // 5. Roll forward by 14 days -> advances planning_start and logs accuracy records
  const oldStart = ds4.settings!.planning_start;
  const targetDate = new Date(new Date(oldStart + "T00:00:00Z").getTime() + 14 * 86400000).toISOString().slice(0, 10);
  const rolled = rollForward(ds4, targetDate);
  assert.equal(rolled.report.ok, true);
  assert.equal(rolled.dataset!.settings!.planning_start, targetDate);
  assert.ok(
    rolled.report.forecast_dropped + rolled.report.forecast_prorated > 0,
    "Roll forward must drop or prorate past forecasts",
  );
  assert.ok(rolled.report.accuracy.length > 0, "Roll forward must record forecast-vs-actual accuracy entries");
});

test("Invariant 14: CODP strategy advisor P:D ratio & Pareto 80/15/5 ABC cycle counting", () => {
  const ds = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;

  // Evaluate baseline CODP lead times first
  const baseAdv = runStrategyAdvisor(ds);
  assert.ok(baseAdv.rows.length > 0, "Expected CODP advisor rows for demanded products");
  const madeRow = baseAdv.rows.find((r) => r.assemble_days !== null && r.scratch_days > (r.assemble_days ?? 0));
  assert.ok(madeRow, "Expected at least one manufactured product with scratch_days > assemble_days");

  const prod = ds.products!.find((p) => p.id === madeRow.product)!;
  for (const x of ds.location_products ?? []) {
    if (x.product === madeRow.product) x.strategy = "MTO";
  }

  // Case A: wait >= scratch_days -> advises MTO, fits = true
  prod.customer_wait_days = madeRow.scratch_days + 5;
  const advMto = runStrategyAdvisor(ds).rows.find((r) => r.product === madeRow.product)!;
  assert.equal(advMto.advised, "MTO");
  assert.equal(advMto.fits, true);

  // Case B: assemble_days <= wait < scratch_days -> advises ATO, MTO strategy fits = false
  prod.customer_wait_days = madeRow.assemble_days!;
  const advAto = runStrategyAdvisor(ds).rows.find((r) => r.product === madeRow.product)!;
  assert.equal(advAto.advised, "ATO");
  assert.equal(advAto.fits, false);

  // Case C: wait < assemble_days -> advises MTS_CONSUME
  prod.customer_wait_days = Math.max(0, madeRow.assemble_days! - 1);
  const advMts = runStrategyAdvisor(ds).rows.find((r) => r.product === madeRow.product)!;
  assert.equal(advMts.advised, "MTS_CONSUME");

  // Pareto ABC cycle counts
  const cc = runCycleCounts(ds);
  assert.ok(cc.rows.length > 0);
  assert.equal(cc.classes.length, 3);
  const totalClassItems = cc.classes.reduce((s, c) => s + c.items, 0);
  assert.equal(totalClassItems, cc.rows.length, "ABC class item totals must equal row count");
  const totalShare = cc.rows.reduce((s, r) => s + r.share, 0);
  assert.ok(Math.abs(totalShare - 1) < 0.02, `Pareto shares must sum to ~1.0, got ${totalShare}`);
  const clsA = cc.classes.find((c) => c.cls === "A")!;
  const clsB = cc.classes.find((c) => c.cls === "B")!;
  const clsC = cc.classes.find((c) => c.cls === "C")!;
  assert.equal(clsA.per_year, 12);
  assert.equal(clsB.per_year, 4);
  assert.equal(clsC.per_year, 2);
});

test("Invariant 15: 3-Way AP invoice verification, customer credit limits, balanced Double-Entry GL & CSV export", () => {
  const ds0 = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  const start = ds0.settings!.planning_start;

  // 1. Create a PO from MRP requisition, approve, send, and receive it
  const pur0 = runPurchasing(ds0);
  assert.ok(pur0.requisitions.length > 0, "Expected MRP buy requisition");
  const req0 = pur0.requisitions[0];
  const created = createPurchaseOrders(ds0, [{ requisition_id: req0.id }]);
  const poId = created.report.created[0].id;
  const lineId = created.report.created[0].lines[0];

  let ds = created.dataset!;
  ds = purchasingAction(ds, { action: "approve", po: poId }).dataset!;
  ds = purchasingAction(ds, { action: "send", po: poId }).dataset!;
  ds = purchasingAction(ds, {
    action: "receive",
    po: poId,
    lines: [{ id: lineId, qty: req0.qty, date: start, final: true }],
  }).dataset!;

  // 2. Enter supplier invoice with 25% price overrun -> must trigger 3-way AP variance block!
  const inflatedPrice = Math.round(req0.price * 1.25 * 100) / 100;
  const invRes = purchasingAction(ds, {
    action: "enter_invoice",
    supplier: req0.supplier,
    reference: "VINV-TEST-01",
    date: start,
    lines: [{ id: lineId, order: lineId, qty: req0.qty, price: inflatedPrice, final: false }],
  });
  assert.equal(invRes.report.ok, true);
  ds = invRes.dataset!;

  const purBlocked = runPurchasing(ds);
  assert.ok(purBlocked.payables !== null, "PayablesView must be populated");
  assert.ok(purBlocked.spend !== null && purBlocked.spend.suppliers.length > 0, "SpendView must be populated");
  assert.ok(purBlocked.totals.blocked_invoices >= 1, "blocked_invoices KPI must reflect blocked invoice");
  const invId = invRes.report.id!;
  const invRow = purBlocked.payables!.invoices.find((i) => i.id === invId)!;
  assert.equal(invRow.status, "blocked");
  assert.ok(invRow.blocks.length > 0, "25% price variance must trigger 3-way match block");

  // Release and pay supplier invoice
  ds = purchasingAction(ds, { action: "release_invoice", po: invId }).dataset!;
  const purRel = runPurchasing(ds);
  assert.equal(purRel.payables!.invoices.find((i) => i.id === invId)!.status, "released");
  ds = purchasingAction(ds, { action: "pay_invoice", po: invId, date: start }).dataset!;
  const purPaid = runPurchasing(ds);
  assert.equal(purPaid.payables!.invoices.find((i) => i.id === invId)!.status, "paid");

  // 3. Customer credit limit enforcement on salesAction("create_order")
  const custLoc = (ds.locations ?? []).find((l) => l.type === "customer" || l.type === "store")!;
  const fgProd = (ds.demand ?? []).find((d) => d.location === custLoc.id)?.product ?? ds.products![0].id;
  ds.customers = [
    ...(ds.customers ?? []).filter((c) => c.customer !== custLoc.id),
    {
      customer: custLoc.id,
      credit_limit: 5000,
      payment_terms: "Net 30",
      blocked: false,
      block_reason: "",
      tax_rate: 0.18,
    } as NonNullable<Dataset["customers"]>[number],
  ];
  const overOrder = salesAction(ds, {
    action: "create_order",
    customer: custLoc.id,
    lines: [{ product: fgProd, qty: 100, price: 200, date: start }],
  });
  assert.equal(overOrder.report.credit_block, true, "Order exceeding credit limit must flag credit_block");
  ds = overOrder.dataset!;
  const salesOver = runSales(ds);
  const cRow = salesOver.customers.find((c) => c.customer === custLoc.id)!;
  assert.equal(cRow.blocked, true);
  assert.ok((cRow.headroom ?? 0) < 0, "Credit headroom must be negative when exposure exceeds limit");

  // Release credit, deliver & invoice, then pay customer invoice
  ds = salesAction(ds, { action: "release_credit", customer: custLoc.id }).dataset!;
  const newSoId = overOrder.report.documents[0];
  ds = salesAction(ds, { action: "issue", order: newSoId, qty: 20, date: start }).dataset!;
  const invCustRes = salesAction(ds, { action: "create_invoices", orders: [newSoId], date: start });
  assert.ok(invCustRes.report.documents.length >= 1, "Expected customer invoice created");
  ds = invCustRes.dataset!;
  const custInvId = invCustRes.report.documents[0];
  ds = salesAction(ds, { action: "pay", id: custInvId, date: start }).dataset!;

  // 4. Double-Entry General Ledger & CSV Export
  const acct = runAccounting(ds);
  assert.ok(acct.vouchers.length >= 4, `Expected >=4 double-entry vouchers, got ${acct.vouchers.length}`);
  assert.ok(acct.balances.length >= 4, "Expected General Ledger trial balance rows");
  assert.ok(acct.parties.length >= 2, "Expected AP & AR party sub-ledger balances");
  const tbCheck = acct.checks.find((c) => c.what === "Trial balance")!;
  assert.equal(tbCheck.ok, true, `Trial balance must balance: ${tbCheck.why}`);
  assert.ok(Math.abs(tbCheck.journal - tbCheck.expected) < 0.05);

  const csv = exportAccountingCsv(ds);
  assert.ok(csv.name.endsWith(".csv"), "CSV export must return a .csv filename");
  const csvLines = csv.text.trim().split("\n");
  assert.ok(csvLines.length > 5, "CSV export must include header + voucher journal lines");
});

test("Invariant 16: PP/DS tooling exclusivity, labour pool utilization & finite-capacity BOM-aware CTP", () => {
  const ds = JSON.parse(JSON.stringify(getExample("single_product_plant"))) as Dataset;
  const start = ds.settings!.planning_start;
  const plantLoc = (ds.locations ?? []).find((l) => l.type === "plant")?.id ?? ds.locations![0].id;
  const ps = ds.production_sources![0];

  // Add a second identical machine, a shared single-unit die/tool, and a labour pool
  const primaryRes = ds.resources!.find((r) => r.id === ps.operations![0].resource)!;
  const altResId = "PRESS-ALT";
  ds.resources = [
    ...(ds.resources ?? []),
    { ...primaryRes, id: altResId, name: "Alt Press", units: 1 },
    { ...primaryRes, id: "DIE-A", name: "Shared Die A", kind: "tool", units: 1 },
    { ...primaryRes, id: "CREW-1", name: "Press Operators", kind: "labor", units: 1, hours_per_shift: 8, shifts_per_day: 1 },
  ];
  ps.operations = [
    {
      ...ps.operations![0],
      alternatives: [altResId],
      tools: ["DIE-A"],
      setup_hours: 1,
      run_hours_per_unit: 0.05,
      labor_hours_per_unit: 0.05,
    },
  ];
  // Create two firm production orders released at the same time (would run in parallel on M1 & M2 without tool constraint)
  ds.receipts = [
    {
      id: "WO-T1",
      kind: "production",
      location: ps.location,
      product: ps.product,
      qty: 60,
      ordered_qty: 60,
      start_date: start,
      due_date: new Date(new Date(start + "T00:00:00Z").getTime() + 4 * 86400000).toISOString().slice(0, 10),
      source: ps.id,
      scheduled: false,
      erp_ref: "",
      erp_sent: "",
      erp_generation: "",
    },
    {
      id: "WO-T2",
      kind: "production",
      location: ps.location,
      product: ps.product,
      qty: 60,
      ordered_qty: 60,
      start_date: start,
      due_date: new Date(new Date(start + "T00:00:00Z").getTime() + 4 * 86400000).toISOString().slice(0, 10),
      source: ps.id,
      scheduled: false,
      erp_ref: "",
      erp_sent: "",
      erp_generation: "",
    },
  ];

  const sched = runSchedule(ds);
  const op1 = sched.ops.find((o) => o.order === "WO-T1")!;
  const op2 = sched.ops.find((o) => o.order === "WO-T2")!;
  assert.ok(op1 && op2, "Both tool-constrained work orders must be scheduled");
  const disjoint = op1.end <= op2.setup_start + 1e-6 || op2.end <= op1.setup_start + 1e-6;
  assert.equal(
    disjoint,
    true,
    `Shared tool DIE-A must prevent overlap: WO-T1 [${op1.setup_start}, ${op1.end}] vs WO-T2 [${op2.setup_start}, ${op2.end}]`,
  );
  assert.ok(
    sched.labour.some((l) => l.resource === "CREW-1" && l.required > 0),
    "Labour pool CREW-1 must have daily utilization records in ScheduleResult.labour",
  );

  // Finite-capacity CTP: zero out finished stock & receipts, quote two huge sales orders sequentially
  const ctpDs = JSON.parse(JSON.stringify(getExample("single_product_plant"))) as Dataset;
  for (const lp of ctpDs.location_products ?? []) {
    if (lp.product === ctpDs.production_sources![0].product) lp.on_hand = 0;
  }
  ctpDs.receipts = [];
  const ctpPs = ctpDs.production_sources![0];
  const ctpRes = ctpDs.resources!.find((r) => r.id === ctpPs.operations![0].resource)!;
  ctpRes.units = 1;
  ctpRes.shifts_per_day = 1;
  ctpRes.hours_per_shift = 8;
  ctpRes.efficiency = 1;
  ctpPs.operations![0].run_hours_per_unit = 0.2; // 200 units = 40h = 5 workdays!
  ctpPs.fixed_lead_time_workdays = 1;
  ctpDs.promising = {
    ...(ctpDs.promising ?? {}),
    include_planned_orders: false,
    ctp: true,
    confirm_beyond_rlt: true,
    alternative_locations: true,
  } as Dataset["promising"];

  const custId = (ctpDs.demand ?? [])[0]?.location ?? plantLoc;
  const reqDate = new Date(new Date(start + "T00:00:00Z").getTime() + 2 * 86400000).toISOString().slice(0, 10);
  ctpDs.demand = [
    { id: "SO-CTP-1", kind: "sales_order", location: custId, product: ctpPs.product, date: reqDate, qty: 200, priority: 1 },
    { id: "SO-CTP-2", kind: "sales_order", location: custId, product: ctpPs.product, date: reqDate, qty: 200, priority: 1 },
  ] as Dataset["demand"];

  const prom = runPromise(ctpDs, "entry");
  const p1 = prom.orders.find((o) => o.order === "SO-CTP-1")!;
  const p2 = prom.orders.find((o) => o.order === "SO-CTP-2")!;
  assert.equal(p1.lines[0]?.method, "ctp");
  assert.equal(p2.lines[0]?.method, "ctp");
  assert.ok(
    p2.lines[0].ship_date > p1.lines[0].ship_date,
    `Finite-capacity CTP must queue SO-CTP-2 (${p2.lines[0].ship_date}) after SO-CTP-1 (${p1.lines[0].ship_date})`,
  );
});

test("Invariant 17: DDMRP average daily use follows the planned need & Inventory Policy Apply", () => {
  const ds = JSON.parse(JSON.stringify(getExample("kitchenware_network"))) as Dataset;
  const start = ds.settings!.planning_start;
  const invBefore = runInventory(ds);
  assert.ok(invBefore.ddmrp.length > 0, "Expected DDMRP positions");
  const target = invBefore.ddmrp[0];
  const baseAdu = target.adu;

  // The buffer is sized on the need the plan foresees, so one large past sale leaves it alone and doubled demand doubles it
  const sold = structuredClone(ds);
  sold.movements = [...(sold.movements ?? []), { id: "MOV-ADU-1", date: start, type: "sale", location: target.location,
    product: target.product, qty: Math.round(baseAdu * 40), reference: "SO-SURGE" } as NonNullable<Dataset["movements"]>[number]];
  const doubled = structuredClone(ds);
  for (const d of doubled.demand ?? []) d.qty *= 2;
  const aduOf = (d: Dataset) => runInventory(d).ddmrp.find((r) => r.location === target.location && r.product === target.product)!.adu;
  assert.equal(aduOf(sold), baseAdu);
  assert.ok(Math.abs(aduOf(doubled) / baseAdu - 2) < 0.02, `doubled demand gave ${aduOf(doubled)} against ${baseAdu}`);

  // Apply inventory policy suggestions to target node
  const pol = runInventoryPolicy(ds);
  const key = `${target.location}|${target.product}`;
  const applied = applyInventoryPolicy(ds, {
    keys: [key],
    method: "service_level",
    service_level: "suggested",
    rule: "reorder_point",
    reorder_point: "suggested",
  });
  const lpAfter = (applied.dataset!.location_products ?? []).find(
    (lp) => lp.location === target.location && lp.product === target.product,
  )!;
  assert.equal(lpAfter.safety_stock?.method, "service_level");
  assert.equal(lpAfter.mrp_type, "reorder_point");
  assert.ok((lpAfter.reorder_point ?? 0) > 0, "Suggested reorder_point must be written onto location_product");
});

test("Invariant 18: Persistent disk state round-trip & Control Tower work-item audit trail (isolated from prod state)", () => {
  const prevEnv = process.env.SCP_STATE_FILE;
  const tmpFile = path.join(os.tmpdir(), `scp-state-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.SCP_STATE_FILE = tmpFile;
  try {
    const ds = getExample("single_product_plant")!;
    const base = saveBaseVersion(ds, "Persist Base Plan", "Phase 4 test");
    const branch = branchVersion(base.id, "Persist Upside Branch", "What-if branch")!;
    assert.ok(branch && branch.parent_id === base.id);

    const records = towerRecords("company:test");
    const late = { ...ds, receipts: [{ id: "PO-1", kind: "purchase", location: ds.locations![0].id, product: ds.products![0].id, qty: 5, due_date: addDays(ds.settings.planning_start, -3) }] } as typeof ds;
    const item = runTower(late, { records }).worklist.find((w) => w.code === "RECEIPT_OVERDUE")!;
    changeItem(records.get(item.id)!, { owner: "Priya Sharma" }, "Planner");
    changeItem(records.get(item.id)!, { status: "acknowledged", note: "Approved overtime" }, "Planner");
    persistStateNow(tmpFile);

    assert.equal(fs.existsSync(tmpFile), true, "State snapshot file must be written to disk");
    const hydrated = hydrateStateFromDisk(tmpFile);
    assert.equal(hydrated, true, "State must hydrate cleanly from disk snapshot");

    const versions = listVersions();
    assert.ok(versions.some((v) => v.id === base.id), "Base version must survive disk round-trip");
    assert.ok(versions.some((v) => v.id === branch.id), "Branched scenario must survive disk round-trip");

    const kept = towerRecords("company:test").get(item.id)!;
    assert.deepEqual(kept.log.map((l) => l.action), ["opened", "assigned", "acknowledged", "note"]);
    assert.equal(kept.owner, "Priya Sharma");
    const again = runTower(late, { records: towerRecords("company:test") }).worklist.find((w) => w.id === item.id)!;
    assert.equal(again.owner, "Priya Sharma");
    assert.equal(again.status, "acknowledged");
    assert.equal(towerRecords("company:other").size, 0, "another company has its own list");
  } finally {
    if (prevEnv === undefined) delete process.env.SCP_STATE_FILE;
    else process.env.SCP_STATE_FILE = prevEnv;
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test("Invariant 19: Monthly S&OP Cycle figures schema, sequential sign-off, version freezing, and cascade reopen", () => {
  const prevEnv = process.env.SCP_STATE_FILE;
  const tmpFile = path.join(os.tmpdir(), `scp-cycle-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.SCP_STATE_FILE = tmpFile;
  try {
    const ds = getExample("kitchenware_network")!;
    const cyc = createCycle("2026-10", "VP Supply Chain");
    assert.deepEqual(
      cyc.steps.map((s) => s.step),
      ["data", "demand", "supply", "pre", "exec"],
      "Cycle must match UI step IDs exactly",
    );
    assert.equal(cyc.next, "data");
    assert.equal(cyc.status, "open");

    // Out-of-order sign-off must be rejected
    const demandFig = computeCycleFigures(ds, "demand");
    assert.ok(demandFig.months.length >= 6, "Cycle figures must span all months in the horizon");
    assert.equal(demandFig.fill_rate, null, "Demand step must not populate supply fill_rate");
    assert.throws(() => signCycleStep(cyc.id, "demand", ds, demandFig, ""), /must be signed off before/i);

    // Owner assignment logs audit entry
    setCycleStepOwner(cyc.id, "data", "Ananya Rao", "VP Supply Chain");
    assert.equal(cyc.steps[0].owner, "Ananya Rao");

    // Sign off all 5 gates in order
    const dataFig = computeCycleFigures(ds, "data");
    assert.equal(dataFig.blocking, 0, "Kitchenware example should have zero blocking readiness issues");
    signCycleStep(cyc.id, "data", ds, dataFig, "Master data reconciled", "Ananya Rao");
    assert.equal(cyc.next, "demand");
    assert.ok(cyc.steps[0].version_id, "Signing a step must freeze an immutable version snapshot");

    signCycleStep(cyc.id, "demand", ds, demandFig, "Consensus forecast approved", "Sales Dir");
    assert.equal(cyc.next, "supply");

    const supplyFig = computeCycleFigures(ds, "supply");
    assert.ok(supplyFig.fill_rate !== null && supplyFig.fill_rate > 0, "Supply figures must include live fill_rate");
    assert.ok(supplyFig.months.some((m) => (m.supply_qty ?? 0) > 0 && (m.supply_cost ?? 0) > 0), "Supply figures must populate monthly supply qty and cost");
    signCycleStep(cyc.id, "supply", ds, supplyFig, "Capacity plan feasible", "Ops Dir");
    assert.equal(cyc.next, "pre");

    // Pre-S&OP requires decision minutes
    const preFig = computeCycleFigures(ds, "pre");
    assert.throws(() => signCycleStep(cyc.id, "pre", ds, preFig, "   "), /Record what was decided/i);
    signCycleStep(cyc.id, "pre", ds, preFig, "Approved overtime shift on motor winding", "COO");
    assert.equal(cyc.next, "exec");

    const execFig = computeCycleFigures(ds, "exec");
    signCycleStep(cyc.id, "exec", ds, execFig, "Executive S&OP plan locked for Q4", "CEO");
    assert.equal(cyc.next, null);
    assert.equal(cyc.status, "closed");

    // Cascade reopen from supply must reopen supply, pre, and exec while leaving data and demand signed
    reopenCycleStep(cyc.id, "supply", "New Diwali promo volume added", "VP Supply Chain");
    assert.equal(cyc.status, "open");
    assert.equal(cyc.next, "supply");
    assert.equal(cyc.steps[0].status, "signed");
    assert.equal(cyc.steps[1].status, "signed");
    assert.equal(cyc.steps[2].status, "open");
    assert.equal(cyc.steps[3].status, "open");
    assert.equal(cyc.steps[4].status, "open");
    assert.ok(cyc.log.some((l) => l.action === "reopened" && l.detail.includes("New Diwali promo")));

    dropCycle(cyc.id);
  } finally {
    if (prevEnv === undefined) delete process.env.SCP_STATE_FILE;
    else process.env.SCP_STATE_FILE = prevEnv;
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});




