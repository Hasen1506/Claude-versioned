import test from "node:test";
import assert from "node:assert/strict";
import { LinearProgram } from "../server/engine/lp.ts";
import { runSop } from "../server/engine/sop.ts";
import { runSchedule } from "../server/engine/schedule.ts";
import { runMonteCarloRisk } from "../server/engine/risk.ts";
import { getExample } from "../server/examples.ts";
import type { Dataset } from "../server/types.ts";

// ---------------------------------------------------------------------------
// 1.1 HiGHS WASM MILP Solver & Discrete S&OP + Scope-3 Carbon Cap
// ---------------------------------------------------------------------------
test("LinearProgram MILP enforces exact binary/integer optimality vs fractional LP relaxation", () => {
  // Minimize 100*y + 2*x subject to x >= 15, x <= 100*y, y in {0,1}, trucks >= x / 10, trucks integer
  const lp = new LinearProgram();
  const x = lp.var("x", 2, 0, 100);
  const y = lp.binary("y", 100);
  const trucks = lp.integer("trucks", 50, 0, 100);

  lp.row("demand", { [x]: 1 }, 15, Infinity);
  lp.row("link", { [x]: 1, [y]: -100 }, -Infinity, 0);
  lp.row("ftl", { [x]: 1, [trucks]: -10 }, -Infinity, 0);

  assert.equal(lp.isMip, true);
  assert.equal(lp.numBinary, 1);
  assert.equal(lp.numInteger, 1);

  const rel = lp.solveRelaxation();
  const mip = lp.solve();

  assert.equal(mip.status, "optimal");
  assert.equal(mip.isMip, true);
  // In LP relaxation: y = 0.15, trucks = 1.5 -> obj = 15 + 30 + 75 = 120
  assert.ok(Math.abs(rel.objective - 120) < 1e-4, `Expected LP relaxation 120, got ${rel.objective}`);
  // In MILP: y = 1, trucks = 2, x = 15 -> obj = 100 + 30 + 100 = 230
  assert.equal(mip.x[y], 1);
  assert.equal(mip.x[trucks], 2);
  assert.ok(Math.abs(mip.objective - 230) < 1e-4, `Expected MILP optimum 230, got ${mip.objective}`);
});

test("runSop supports MILP discrete constraints (setups, MOQ, FTL trucks) and binding Scope-3 CO2 cap", () => {
  const baseDs = getExample("kitchenware_network") as Dataset;
  assert.ok(baseDs);

  // 1. Continuous LP baseline
  const lpRes = runSop(baseDs) as ReturnType<typeof runSop> & {
    milp?: {
      enabled: boolean;
      total_co2_kg: number;
      setup_activations: number;
      integer_trucks: number;
      co2_cap_kg: number | null;
      co2_shadow_price: number;
      mip_integrality_premium: number;
    };
  };
  assert.equal(lpRes.ok, true);
  assert.ok(lpRes.milp, "milp/carbon metadata present on LP solve");
  assert.equal(lpRes.milp.enabled, false);
  assert.ok(lpRes.milp.total_co2_kg > 100, `Expected positive baseline CO2 footprint, got ${lpRes.milp.total_co2_kg}`);

  // 2. MILP mode (enforcing setup binaries + integer FTL trucks + MOQ)
  const milpDs = JSON.parse(JSON.stringify(baseDs)) as Dataset;
  (milpDs as unknown as { sop: Record<string, unknown> }).sop = {
    ...(milpDs.sop ?? {}),
    milp: true,
    enforce_setup: true,
    enforce_moq: true,
    enforce_ftl: true,
  };
  const milpRes = runSop(milpDs) as typeof lpRes;
  assert.equal(milpRes.ok, true);
  assert.equal(milpRes.milp?.enabled, true);
  assert.ok((milpRes.milp?.setup_activations ?? 0) > 0, "MILP activates production setups");
  assert.ok((milpRes.milp?.integer_trucks ?? 0) > 0, "MILP dispatches integer FTL trucks");
  assert.ok(
    (milpRes.economics?.total_cost ?? 0) >= (lpRes.economics?.total_cost ?? 0) - 1,
    "MILP total cost >= continuous LP relaxation",
  );

  // 3. Binding Scope-3 Carbon Cap strictly restricts emissions <= cap
  const tightCap = Math.round(lpRes.milp.total_co2_kg * 0.7);
  const carbonDs = JSON.parse(JSON.stringify(baseDs)) as Dataset;
  (carbonDs as unknown as { sop: Record<string, unknown> }).sop = {
    ...(carbonDs.sop ?? {}),
    co2_cap_kg: tightCap,
  };
  const carbonRes = runSop(carbonDs) as typeof lpRes;
  assert.equal(carbonRes.ok, true);
  assert.ok(
    (carbonRes.milp?.total_co2_kg ?? Infinity) <= tightCap + 1,
    `Carbon-capped CO2 (${carbonRes.milp?.total_co2_kg}) must stay <= cap (${tightCap})`,
  );
  assert.ok((carbonRes.milp?.co2_shadow_price ?? 0) > 0, "Binding CO2 cap produces positive carbon shadow price");
});

// ---------------------------------------------------------------------------
// 1.2 Multi-Start Simulated Annealing Metaheuristic PP/DS Optimizer
// ---------------------------------------------------------------------------
test("runSchedule metaheuristic optimizer matches or beats all 6 greedy dispatch rules", () => {
  const ds = getExample("kitchenware_network") as Dataset;
  const rules = ["edd", "spt", "slack", "cr", "campaign", "backward"] as const;
  const ruleObjs = rules.map((r) => runSchedule(ds, { forceRule: r, forceImprove: false, forceOptimize: false }).kpis.objective);
  const bestGreedy = Math.min(...ruleObjs);

  const opt = runSchedule(ds, { forceOptimize: true });
  assert.equal(opt.ok, true);
  assert.equal(opt.search.mode, "optimized");
  assert.ok(opt.search.optimizer, "optimizer metadata populated");
  assert.ok(
    opt.kpis.objective <= bestGreedy + 1e-4,
    `Metaheuristic objective (${opt.kpis.objective}) must be <= best greedy rule (${bestGreedy})`,
  );
  assert.ok(opt.search.moves_tried >= 50, `Expected thorough SA search (>=50 moves), got ${opt.search.moves_tried}`);
});

// ---------------------------------------------------------------------------
// 1.3 Correlated Monte Carlo Stochastic Risk Twin
// ---------------------------------------------------------------------------
test("runMonteCarloRisk produces deterministic quantiles, VaR/CVaR ordering, and shock monotonicity", () => {
  const ds = getExample("kitchenware_network") as Dataset;

  const calm1 = runMonteCarloRisk(ds, {
    trials: 200,
    seed: 42,
    demand_cv: 0.08,
    supplier_disruption_prob: 0.05,
    lane_delay_prob: 0.05,
    capacity_outage_prob: 0.03,
  });
  const calm2 = runMonteCarloRisk(ds, {
    trials: 200,
    seed: 42,
    demand_cv: 0.08,
    supplier_disruption_prob: 0.05,
    lane_delay_prob: 0.05,
    capacity_outage_prob: 0.03,
  });
  assert.deepEqual(calm1.fill_rate, calm2.fill_rate, "identical seed produces identical quantiles");
  assert.equal(calm1.var_95_revenue, calm2.var_95_revenue);

  // Quantile monotonicity & CVaR >= VaR
  assert.ok(calm1.fill_rate.p10 <= calm1.fill_rate.p50 && calm1.fill_rate.p50 <= calm1.fill_rate.p90);
  assert.ok(calm1.cvar_95_revenue >= calm1.var_95_revenue - 0.01, "CVaR 95% must be >= VaR 95%");
  assert.ok(calm1.fill_histogram.length >= 1, "histogram populated");
  assert.ok(calm1.sku_exposures.length > 0, "SKU exposure table populated");
  assert.equal(calm1.drivers.length, 4, "4 risk sensitivity drivers attributed");

  // Severe stress test strictly lowers mean fill rate & raises Revenue-at-Risk
  const storm = runMonteCarloRisk(ds, {
    trials: 200,
    seed: 42,
    demand_cv: 0.30,
    supplier_disruption_prob: 0.45,
    lane_delay_prob: 0.40,
    lane_delay_days: 12,
    capacity_outage_prob: 0.35,
    capacity_loss_pct: 0.35,
  });
  assert.ok(
    storm.fill_rate.mean < calm1.fill_rate.mean,
    `Storm fill rate (${storm.fill_rate.mean}) must be lower than calm (${calm1.fill_rate.mean})`,
  );
  assert.ok(
    storm.var_95_revenue > calm1.var_95_revenue,
    `Storm VaR 95% (${storm.var_95_revenue}) must exceed calm (${calm1.var_95_revenue})`,
  );
});
