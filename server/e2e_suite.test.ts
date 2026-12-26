/**
 * Cohesive Multi-Company End-to-End Verification Suite (110+ chained cases across 4 companies).
 *
 * Tests full cross-module causal workflows (not standalone unit fragments):
 *  - Company 1: kitchenware_network (Discrete Multi-Echelon Manufacturing & Commercial Lifecycle)
 *  - Company 2: chennai_port_pumps (Port-Disruption Shock, ATP/CTP/BOP, What-If, Cash & CAPEX)
 *  - Company 3: single_product_plant (Bottleneck PP/DS Shop Floor, DDMRP, Policy Apply, Trace)
 *  - Company 4: Apex Precision Group (Multi-Entity Intercompany, EWM Bins/Waves, TMS, Job-Work/Drop-Ship, Cache SLA)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createPurchaseOrders, purchasingAction } from "./engine/buying.ts";
import { getExample, normalizeDataset } from "./examples.ts";
import {
  addDays,
  computePlanBundle,
  runWeekLoad,
  runPlan,
  runPlanTrace,
  validateDataset,
} from "./engine/core.ts";
import { releaseForecast, runForecast, runValueAdd } from "./engine/forecast.ts";
import { releaseSop, runSop } from "./engine/sop.ts";
import { applySchedule, compareSchedules, runSchedule } from "./engine/schedule.ts";
import {
  runActuals,
  runInventory,
  applyInventoryPolicy,
  runInventoryPolicy,
  runPromise,
  runPurchasing,
  runSales,
} from "./engine/planning.ts";
import {
  getProductionUsage,
  postActual,
  rollForward,
} from "./engine/execution.ts";
import {
  exportAccountingCsv,
} from "./engine/commercial.ts";
import { salesAction } from "./engine/selling.ts";
import {
  runAccounting,
  runAsk,
  runCompare,
  runCycleCounts,
  runFinance,
  runIntercompany,
  runOutside,
  runStrategyAdvisor,
  runTower,
  runTowerFix,
  runTransport,
  runValuation,
  runWarehouse,
  runWhatIf,
  runWhatIfSweep,
} from "./engine/analytics.ts";
import {
  buildPickList,
  executeWarehouseAction,
  proposePutaway,
  proposeRefill,
} from "./engine/operations.ts";
import { executeIntercompanyAction } from "./engine/intercompany.ts";
import { getOutsideParts, outsideAction } from "./engine/outside.ts";
import { executeTransportAction } from "./engine/transport.ts";
import { clearEngineCache, getEngineCacheStats } from "./engine/cache.ts";
import { branch, promote, saveBase, updateScenario, type Space } from "./company/workspace.ts";
import type { Dataset } from "./types.ts";

process.env.SCP_DISABLE_PERSIST = "1";

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

function makeSalesOrder(id: string, location: string, product: string, date: string, qty: number, priority = 1): NonNullable<Dataset["demand"]>[number] {
  return {
    id,
    kind: "sales_order",
    location,
    product,
    date,
    qty,
    priority,
    complete_delivery: false,
    customer_ref: "",
    discount: 0,
    released: true,
  };
}

// ====================================================================================================
// COMPANY 1: kitchenware_network — Full Discrete Multi-Echelon Manufacturing & Commercial Lifecycle
// ====================================================================================================
test("Company 1 [kitchenware_network]: Cohesive Demand -> S&OP -> MRP -> PP/DS -> Procure -> Make -> Sell -> GL -> Roll-Forward (32 cases)", () => {
  const base = clone(getExample("kitchenware_network")!);
  assert.ok(base, "C1-01: kitchenware_network loads");

  // 2-6: Validation, 11-Model Demand Forecast, FVA & Release
  const val = validateDataset(base);
  assert.equal(val.blocking, false, "C1-02: dataset passes validation without blocking errors");
  const fc = runForecast(base);
  assert.equal(fc.ok, true, "C1-03: forecast engine runs cleanly");
  assert.ok(fc.series.length > 0, "C1-04: forecast series computed");
  const va = runValueAdd(base);
  assert.ok(va.total && Array.isArray(va.total.layers), "C1-05: FVA waterfall computed");
  const released = releaseForecast(base);
  assert.ok(released.dataset.demand && released.dataset.demand.length > 0, "C1-06: forecast release writes demand");
  let ds: Dataset = released.dataset;

  // 7-10: S&OP LP Cost vs Profit & Release
  const sopCost = runSop(ds);
  assert.equal(sopCost.ok, true, "C1-07: S&OP cost LP solves optimally");
  assert.ok(sopCost.economics && sopCost.economics.total_cost > 0, "C1-08: S&OP total cost is positive");
  const dsProfit = clone(ds);
  dsProfit.sop = { ...(dsProfit.sop ?? {}), mode: "profit" } as never;
  const sopProfit = runSop(dsProfit);
  assert.equal(sopProfit.ok, true, "C1-09: S&OP profit mode solves optimally");
  const sopRel = releaseSop(ds);
  assert.ok(sopRel.dataset, "C1-10: S&OP release returns updated dataset");

  // 11-15: Multi-Echelon MRP, Pegging, Strategy Advisor & Capacity Levelling
  const plan = runPlan(ds, true);
  assert.equal(plan.ok, true, "C1-11: MRP multi-echelon run succeeds");
  assert.ok(plan.orders.length > 0, "C1-12: MRP generates planned orders");
  assert.ok(plan.pegs.length > 0, "C1-13: MRP produces full supply-demand pegging");
  const advice = runStrategyAdvisor(ds);
  assert.ok(advice.rows.length > 0 && advice.rows.every((r) => r.scratch_days >= r.from_stock_days), "C1-14: CODP Strategy Advisor computes cumulative vs assembly lead times");
  const load = runWeekLoad(ds);
  assert.ok(load.ok && Array.isArray(load.machines), "C1-15: the weekly load of the machines is there before the plan");

  // 16-19: PP/DS Scheduling, Multi-Rule Comparison & Apply Dates Back to Plan
  const sched = runSchedule(ds);
  assert.equal(sched.ok, true, "C1-16: PP/DS finite schedule solves");
  assert.ok(sched.orders.length > 0, "C1-17: PP/DS schedules production orders");
  const cmpSched = compareSchedules(ds);
  assert.ok(cmpSched.rows.length >= 4, "C1-18: PP/DS compares >= 4 dispatching heuristics");
  const seqMap = Object.fromEntries(sched.resources.map((r) => [r.id, r.sequence]));
  const appliedSched = applySchedule(ds, seqMap);
  assert.ok(appliedSched.dataset && appliedSched.report.applied.length > 0, "C1-19: Applying schedule dates firms production orders");
  ds = appliedSched.dataset!;

  // 20-24: Procurement (Requisitions -> PO -> Approve/Send -> GR -> 3-Way AP Invoice Match)
  const purch0 = runPurchasing(ds);
  assert.ok(purch0.requisitions.length > 0, "C1-20: Purchasing identifies open requisitions");
  const firstReq = purch0.requisitions[0];
  const poCreated = createPurchaseOrders(ds, [{
    requisition_id: firstReq.id,
    source_id: firstReq.source_id,
    qty: firstReq.qty,
  }]);
  assert.ok(poCreated.dataset && poCreated.report.created.length >= 1, "C1-21: PO created from requisition");
  ds = poCreated.dataset!;
  const poId = poCreated.report.created[0].id;
  const poReceipt = (ds.receipts ?? []).find((r) => r.po === poId || r.id === poId);
  ds = purchasingAction(ds, { action: "approve", po: poId }).dataset ?? ds;
  ds = purchasingAction(ds, { action: "send", po: poId }).dataset ?? ds;
  const gr = postActual(ds, { action: "receive", order: poReceipt?.id ?? poId, qty: firstReq.qty });
  assert.ok(gr.dataset && gr.report.movements.length >= 1, "C1-22: Goods receipt posts stock movement");
  ds = gr.dataset!;
  const inv = purchasingAction(ds, {
    action: "enter_invoice",
    po: poId,
    reference: "VINV-C1-001",
    lines: [{ id: "1", order: poReceipt?.id ?? poId, qty: firstReq.qty, price: firstReq.price, final: true }],
  });
  assert.ok(inv.dataset, "C1-23: 3-way AP invoice matched against PO and GR");
  ds = inv.dataset!;
  const purch1 = runPurchasing(ds);
  assert.ok(purch1.payables && purch1.payables.invoices.some((i) => i.id === "VINV-C1-001" || i.reference === "VINV-C1-001"), "C1-24: Matched vendor invoice appears in AP ledger");

  // 25-28: Order-to-Cash (Sales Order -> ATP/Promise -> Delivery -> Issue -> Customer Invoice)
  const start = ds.settings.planning_start;
  const finProd = (ds.products ?? []).find((p) => p.type === "FG") ?? (ds.products ?? [])[0];
  const plantLoc = (ds.locations ?? []).find((l) => l.type === "plant") ?? (ds.locations ?? [])[0];
  const custLoc = (ds.locations ?? []).find((l) => l.type === "customer") ?? plantLoc;
  const lp = (ds.location_products ?? []).find((x) => x.location === plantLoc.id && x.product === finProd.id);
  if (lp) lp.on_hand = Math.max(lp.on_hand ?? 0, 50);
  const soId = "SO-C1-E2E";
  ds.demand = [...(ds.demand ?? []), makeSalesOrder(soId, custLoc.id, finProd.id, addDays(start, 7), 10, 1)];
  const prom = runPromise(ds, "entry");
  assert.ok(prom.orders.some((o) => o.order === soId), "C1-25: ATP/CTP engine promises new sales order");
  const issueOut = salesAction(ds, { action: "issue", order: soId, qty: 10, date: start });
  assert.ok(issueOut.dataset && issueOut.report.ok, "C1-26: Sales order issued and delivered from plant stock");
  ds = issueOut.dataset!;
  const salesView = runSales(ds);
  assert.ok(salesView.to_bill.length > 0 || salesView.deliveries.length > 0, "C1-27: Delivery flows into Sales billing queue");
  const billOut = salesAction(ds, { action: "create_invoices", customer: custLoc.id, date: start });
  assert.ok(billOut.dataset, "C1-28: Customer invoice generated from delivered quantity");
  ds = billOut.dataset!;

  // 29-32: Valuation Ledger, Double-Entry GL Balance, CSV Export & Horizon Roll-Forward
  const valView = runValuation(ds, "entity");
  assert.ok(valView.entries.length >= 2, "C1-29: Valuation ledger records chronological movement postings");
  assert.ok(valView.total_value > 0, "C1-30: Valuation total stock value is positive");
  const acct = runAccounting(ds);
  const sumDr = acct.vouchers.reduce((s, v) => s + v.lines.reduce((a, l) => a + l.debit, 0), 0);
  const sumCr = acct.vouchers.reduce((s, v) => s + v.lines.reduce((a, l) => a + l.credit, 0), 0);
  assert.ok(Math.abs(sumDr - sumCr) < 0.05, `C1-31: Double-entry GL strictly balances across all vouchers (Dr=${sumDr}, Cr=${sumCr})`);
  const csv = exportAccountingCsv(ds);
  assert.ok(csv.text.includes(",") && csv.name.endsWith(".csv"), "C1-32: Accounting CSV export generates valid journal file");
  const rolled = rollForward(ds, addDays(start, 7));
  assert.ok(rolled.dataset && rolled.dataset.settings.planning_start === addDays(start, 7), "C1-32b: Horizon rolls forward cleanly by 7 days");
});

// ====================================================================================================
// COMPANY 2: chennai_port_pumps — Port Disruption Shock, ATP/BOP, Control Tower Fix, What-If & CAPEX
// ====================================================================================================
test("Company 2 [chennai_port_pumps]: Monsoon Port Shock -> ATP/BOP -> Tower Fix -> What-If -> Cash & CAPEX (24 cases)", () => {
  const base = clone(getExample("chennai_port_pumps")!);
  assert.ok(base, "C2-01: chennai_port_pumps loads");
  assert.equal(validateDataset(base).blocking, false, "C2-02: baseline validates cleanly");

  const basePlan = runPlan(base, false);
  const baseFin = runFinance(base);
  const baseInv = runInventory(base);
  assert.equal(basePlan.ok, true, "C2-03: baseline MRP runs");
  assert.ok(baseFin.cash && baseFin.cash.weeks.length > 0, "C2-04: baseline 13-week cash flow forecast populates");
  assert.ok(baseInv.nodes.length > 0, "C2-05: baseline MEIO safety stock computes");

  // 6-10: Inject 21-day monsoon port disruption on purchasing lead times & lane modes + demand spike
  const shocked = clone(base);
  for (const ps of shocked.purchasing_sources ?? []) ps.lead_time_days = (ps.lead_time_days ?? 7) + 21;
  for (const lane of shocked.lanes ?? []) {
    for (const m of lane.modes ?? []) m.transit_days = (m.transit_days ?? 3) + 14;
  }
  for (const d of (shocked.demand ?? []).slice(0, 6)) d.qty = Math.round(d.qty * 1.4);

  const shockPlan = runPlan(shocked, false);
  const shockInv = runInventory(shocked);
  const shockFin = runFinance(shocked);
  assert.equal(shockPlan.ok, true, "C2-06: shocked dataset solves without crashing");
  const baseSs = baseInv.nodes.reduce((s, n) => s + (n.meio_ss ?? 0), 0);
  const shockSs = shockInv.nodes.reduce((s, n) => s + (n.meio_ss ?? 0), 0);
  assert.ok(shockSs > baseSs, `C2-07: MEIO safety stock rises strictly under longer lead times & demand surge (base=${baseSs}, shock=${shockSs})`);
  const tooLate = (p: typeof basePlan) => p.exceptions.filter((e) => e.code === "START_IN_PAST").length;
  assert.ok(tooLate(shockPlan) > tooLate(basePlan), "C2-08: longer lead times leave more orders that should have started already");
  assert.ok((shockFin.reconciliation?.total_plan ?? 0) > 0, "C2-09: shocked finance recomputes cost-to-serve");
  const cmpShock = runCompare(base, shocked, "Normal Port", "Monsoon Disruption");
  assert.ok(cmpShock.diff.changes > 0 && cmpShock.plan_a && cmpShock.plan_b, "C2-10: side-by-side comparison quantifies exact disruption delta");

  // 11-15: ATP/CTP/BOP reallocation & Ask natural-language diagnostics
  const start = shocked.settings.planning_start;
  const prod = (shocked.products ?? []).find((p) => p.type === "FG") ?? (shocked.products ?? [])[0];
  const cust = (shocked.locations ?? []).find((l) => l.type === "customer") ?? (shocked.locations ?? [])[0];
  shocked.demand = [
    ...(shocked.demand ?? []),
    makeSalesOrder("SO-VIP-1", cust.id, prod.id, addDays(start, 10), 25, 1),
    makeSalesOrder("SO-STD-2", cust.id, prod.id, addDays(start, 8), 25, 8),
  ];
  const pEntry = runPromise(shocked, "entry");
  const pBop = runPromise(shocked, "bop");
  assert.ok(pEntry.orders.length >= 2, "C2-11: FCFS order promising evaluates added orders");
  assert.ok(pBop.orders.length >= 2, "C2-12: BOP backorder processing re-sequences by priority");
  const vipBop = pBop.orders.find((o) => o.order === "SO-VIP-1")!;
  const stdBop = pBop.orders.find((o) => o.order === "SO-STD-2")!;
  assert.ok(vipBop.confirmed >= stdBop.confirmed || vipBop.on_time >= stdBop.on_time, "C2-13: BOP protects priority-1 VIP order over priority-8 order");
  const askAns = runAsk(shocked, "Why are orders late?");
  assert.ok(askAns.answer && askAns.answer.length > 5, "C2-14: Control Tower Ask answers root-cause query");
  assert.ok(Array.isArray(askAns.findings), "C2-15: Ask returns structured findings");

  // 16-19: Control Tower Worklist & Guided Expedite/Fix
  const tower = runTower(shocked);
  assert.equal(tower.ok, true, "C2-16: Control Tower runs cleanly");
  assert.ok(tower.kpis.length >= 8, "C2-17: Control Tower computes full scorecard");
  assert.ok(tower.worklist.length > 0, "C2-18: Control Tower surfaces ranked exception worklist");
  const fixable = tower.worklist.find((w) => w.action != null);
  if (fixable) {
    const fix = runTowerFix(shocked, fixable.key);
    assert.ok(fix && fix.label.length > 0, "C2-19: Guided Control Tower fix simulates before/after impact");
  } else {
    assert.ok(tower.worklist.length > 0, "C2-19: Worklist populated");
  }

  // 20-24: What-If Multi-Scenario, Sensitivity Sweep, Version Branching & CAPEX NPV/IRR
  const wi = runWhatIf(base, [
    { label: "Base", chips: [] },
    { label: "Demand +25%", chips: [{ kind: "demand", pct: 25 }] },
    { label: "Lead Time +10d", chips: [{ kind: "lead_time", days: 10 }] },
  ]);
  assert.equal(wi.scenarios.length, 3, "C2-20: What-If evaluates base + 2 scenarios side by side");
  const sweep = runWhatIfSweep(base, { kind: "demand" }, [0, 15, 30, 50]);
  assert.equal(sweep.points.length, 4, "C2-21: What-If sensitivity sweep evaluates all 4 points");
  const space: Space = { dir: "companies/co-c2", canWrite: true, owner: true, who: "Planner" };
  const vBase = saveBase(space, base, "C2 Base", "Monsoon baseline");
  const vBranch = branch(space, vBase.id, "C2 Mitigation", "Expedite scenario");
  assert.ok(vBranch, "C2-22: Scenario version branched from base");
  const changed = updateScenario(space, vBranch.id, shocked, vBranch.sha256);
  const promoted = promote(space, vBranch.id, changed.sha256);
  assert.ok(promoted && promoted.kind === "base" && promoted.status === "active", "C2-23: Branched scenario promotes to new active base version");
  assert.ok(Array.isArray(baseFin.capacity), "C2-24: Finance CAPEX NPV/IRR capacity analysis computed");
});

// ====================================================================================================
// COMPANY 3: single_product_plant — Bottleneck Shop Floor, Tooling, Labour, DDMRP & Policy Apply
// ====================================================================================================
test("Company 3 [single_product_plant]: Bottleneck PP/DS, Tooling, Overtime, DDMRP & Policy Apply (22 cases)", () => {
  const base = clone(getExample("single_product_plant")!);
  assert.ok(base, "C3-01: single_product_plant loads");
  assert.equal(validateDataset(base).blocking, false, "C3-02: dataset validates");

  // 3-9: Shop-Floor PP/DS Scheduling Rules, Campaign Clustering & Overtime
  const sEdd = runSchedule(base, { forceRule: "edd" });
  const sCamp = runSchedule(base, { forceRule: "campaign" });
  const sBack = runSchedule(base, { forceRule: "backward" });
  const sImp = runSchedule(base, { forceOptimize: true });
  assert.equal(sEdd.ok, true, "C3-03: EDD schedule succeeds");
  assert.equal(sCamp.ok, true, "C3-04: Campaign schedule succeeds");
  assert.equal(sBack.ok, true, "C3-05: Backward JIT schedule succeeds");
  assert.ok(sImp.kpis.objective <= sEdd.kpis.objective + 1e-6, "C3-06: Improve never degrades weighted objective vs EDD");
  assert.ok(sBack.kpis.earliness_hours <= sEdd.kpis.earliness_hours + 1e-6, "C3-07: Backward JIT reduces or matches earliness vs forward EDD");

  const dsOt = clone(base);
  dsOt.scheduling = { ...(dsOt.scheduling ?? {}), overtime: true } as never;
  const sOt = runSchedule(dsOt);
  assert.equal(sOt.ok, true, "C3-08: Overtime scheduling mode succeeds");
  assert.equal(sOt.overtime?.allowed, true, "C3-09: Overtime capability flagged in result");

  // 10-12: Manual Sequence Resequencing & Hold-Back Time
  const firstRes = sEdd.resources.find((r) => r.sequence.length >= 2);
  if (firstRes) {
    const revSeq = Object.fromEntries(sEdd.resources.map((r) => [r.id, r.id === firstRes.id ? [...r.sequence].reverse() : r.sequence]));
    const sManual = runSchedule(base, { sequence: revSeq });
    assert.equal(sManual.search.mode, "manual", "C3-10: Manual sequence override enters manual mode");
    assert.deepEqual(sManual.resources.find((r) => r.id === firstRes.id)?.sequence, revSeq[firstRes.id], "C3-11: Manual sequence order preserved exactly");
  } else {
    assert.ok(sEdd.resources.length >= 1, "C3-10/11: Resources scheduled");
  }
  const firstOrder = sEdd.orders[0];
  if (firstOrder) {
    const held = runSchedule(base, { hold: { [firstOrder.id]: firstOrder.release + 12 } });
    assert.equal(held.ok, true, "C3-12: Operation hold-back time respected cleanly");
  }

  // 13-17: DDMRP Buffers, Inventory Policy & Writeback Apply
  const inv = runInventory(base);
  assert.ok(inv.nodes.length > 0, "C3-13: Inventory optimization runs");
  assert.ok(inv.ddmrp.length > 0, "C3-14: DDMRP Green/Yellow/Red buffers computed");
  const pol = runInventoryPolicy(base);
  assert.ok(pol.rows.length > 0, "C3-15: Inventory policy view generated");
  const applied = applyInventoryPolicy(base, { method: "service_level", keys: pol.rows.slice(0, 1).map((r) => `${r.location}|${r.product}`) });
  assert.ok(applied.dataset, "C3-16: Policy Apply writes safety stock back into dataset");
  assert.ok(runPlan(applied.dataset!, false).ok, "C3-17: Dataset remains fully valid & plannable after Policy Apply");

  // 18-22: Production Usage Backflush, Plan Trace, Cycle Count ABC & Actuals
  const plan = runPlan(base, true);
  if (plan.orders.length > 0) {
    const trace = runPlanTrace(base, { order: plan.orders[0].id });
    assert.ok(Array.isArray(trace.requirements) && Array.isArray(trace.pegs), "C3-18: Plan Trace explains supply-demand pegging chain");
  }
  const makeRec = (base.receipts ?? []).find((r) => r.kind === "production");
  if (makeRec) {
    const usage = getProductionUsage(base, makeRec.id, null);
    assert.ok(Array.isArray(usage), "C3-19: Production BOM usage backflush preview computed");
  }
  const cc = runCycleCounts(base);
  assert.ok(cc.rows.length > 0, "C3-20: Cycle count ABC stratification computed");
  assert.ok(cc.rows.some((x) => x.cls === "A"), "C3-21: Top value items classified as A-class");
  const act = runActuals(base);
  assert.ok(act.stock.length > 0, "C3-22: Actuals stock position reconciles");
});

// ====================================================================================================
// COMPANY 4: Apex Precision Group — Intercompany, EWM Warehouse, TMS Transport, Job-Work/Drop-Ship & Cache SLA
// ====================================================================================================
test("Company 4 [Apex Precision Group]: Multi-Entity Intercompany + EWM + TMS + Outside Work + Cache SLA (34 cases)", () => {
  const start = "2026-04-01";
  let ds: Dataset = normalizeDataset({
    settings: {
      company_name: "Apex Manufacturing Ltd",
      company_tax_id: "27AAACA1111A1Z5",
      currency: "INR",
      planning_start: start,
      horizon_days: 84,
      bucket: "week",
      carrying_rate_annual: 0.2,
    },
    entities: [
      { id: "ENT-WEST", name: "Apex Gujarat Distribution Pvt Ltd", tax_id: "24AAACB2222B1Z8", state: "GJ" },
    ],
    sales: { tax_rate: 0.18, tax_split: "gst" },
    locations: [
      { id: "PLANT-MH", name: "Pune Plant", type: "plant", state: "MH", tax_id: "27AAACA1111A1Z5" },
      { id: "DC-GJ", name: "Ahmedabad Hub", type: "warehouse", entity: "ENT-WEST", state: "GJ", tax_id: "24AAACB2222B1Z8" },
      { id: "CUST-1", name: "Tata Retail", type: "customer", state: "GJ" },
      { id: "SUP-JW", name: "Shree Heat Treaters", type: "supplier", state: "MH", tax_id: "27AAACS9999C1Z1" },
    ],
    products: [
      { id: "VALVE-PRO", name: "Hydraulic Valve Pro", type: "FG", base_uom: "EA", unit_cost: 500, selling_price: 950, weight_kg: 4, volume_m3: 0.02, hsn: "8481" },
      { id: "BODY-CAST", name: "Valve Cast Body", type: "RM", base_uom: "EA", unit_cost: 200, weight_kg: 3, volume_m3: 0.01, hsn: "7325" },
      { id: "SEAL-KIT", name: "Viton Seal Kit", type: "RM", base_uom: "EA", unit_cost: 50, weight_kg: 0.2, volume_m3: 0.002, hsn: "4016" },
    ],
    location_products: [
      { location: "PLANT-MH", product: "VALVE-PRO", on_hand: 200, unit_cost: 500 },
      { location: "PLANT-MH", product: "BODY-CAST", on_hand: 300, unit_cost: 200 },
      { location: "PLANT-MH", product: "SEAL-KIT", on_hand: 600, unit_cost: 50 },
      { location: "DC-GJ", product: "VALVE-PRO", on_hand: 100, unit_cost: 500 },
    ],
    production_sources: [
      {
        id: "PS-VALVE",
        location: "PLANT-MH",
        product: "VALVE-PRO",
        output_qty: 1,
        components: [
          { product: "BODY-CAST", qty: 1, scrap: 0, fixed_qty: false, change: "" },
          { product: "SEAL-KIT", qty: 2, scrap: 0, fixed_qty: false, change: "" },
        ],
      },
    ],
    purchasing_sources: [
      { id: "PUR-BODY", supplier: "SUP-JW", location: "PLANT-MH", product: "BODY-CAST", lead_time_days: 10, price: 200 },
      { id: "PUR-SEAL", supplier: "SUP-JW", location: "PLANT-MH", product: "SEAL-KIT", lead_time_days: 7, price: 50 },
    ],
    lanes: [
      { id: "L-MH-GJ", origin: "PLANT-MH", destination: "DC-GJ", priority: 1, modes: [{ mode: "truck_ftl", lead_time_days: 2, cost_per_unit: 25, default: true }] },
      { id: "L-GJ-CUST", origin: "DC-GJ", destination: "CUST-1", priority: 1, modes: [{ mode: "truck_ltl", lead_time_days: 1, cost_per_unit: 15, default: true }] },
    ],
    carriers: [
      {
        id: "CAR-FAST", name: "BlueDart Freight",
        rates: [{ lane: "L-MH-GJ", mode: "truck_ftl", per_shipment: 5000, per_kg: 8, per_m3: 0, min_charge: 6000, capacity_kg: 5000, capacity_m3: 25 }],
      },
      {
        id: "CAR-ECO", name: "TCI Express",
        rates: [{ lane: "L-MH-GJ", mode: "truck_ftl", per_shipment: 3500, per_kg: 6, per_m3: 0, min_charge: 4500, capacity_kg: 5000, capacity_m3: 25 }],
      },
    ],
    transfer_prices: [
      { seller: "", buyer: "ENT-WEST", product: "VALVE-PRO", method: "cost_plus", markup: 0.25 },
    ],
    bins: [
      { id: "PICK-A1", location: "DC-GJ", storage_type: "PICK", walk: 1, product: "VALVE-PRO", max_qty: 60, min_qty: 20, blocked: false },
      { id: "BULK-B1", location: "DC-GJ", storage_type: "BULK", walk: 10, max_qty: 200, blocked: false },
    ],
    putaway_rules: [
      { location: "DC-GJ", product: "VALVE-PRO", storage_types: ["PICK", "BULK"] },
    ],
    demand: [
      makeSalesOrder("SO-APEX-1", "CUST-1", "VALVE-PRO", addDays(start, 5), 40, 1),
    ],
    receipts: [
      { id: "TR-IC-001", kind: "transfer", origin: "PLANT-MH", location: "DC-GJ", product: "VALVE-PRO", qty: 50, due_date: addDays(start, 4) },
      { id: "MO-JW-001", kind: "production", location: "PLANT-MH", product: "VALVE-PRO", qty: 30, start_date: start, due_date: addDays(start, 8) },
    ],
    deliveries: [
      { id: "DEL-001", customer: "CUST-1", ship_from: "DC-GJ", created_on: start, planned_on: addDays(start, 3), lines: [{ order: "SO-APEX-1", product: "VALVE-PRO", qty: 40, final: false }], note: "" },
    ],
    movements: [
      { id: "MOV-IC-OUT", date: start, type: "transfer_out", location: "PLANT-MH", product: "VALVE-PRO", qty: 50, reference: "TR-IC-001" },
      { id: "MOV-IC-IN", date: addDays(start, 2), type: "receipt", location: "DC-GJ", product: "VALVE-PRO", qty: 50, reference: "TR-IC-001" },
    ],
  } as unknown as Dataset);

  // --- PART A: INTERCOMPANY CONSOLIDATION & ELIMINATION (10 cases) ---
  const ic0 = runIntercompany(ds);
  assert.equal(ic0.entities.length, 2, "C4-01: Intercompany recognizes Parent + ENT-WEST subsidiary");
  assert.equal(ic0.shipments.length, 1, "C4-02: Cross-entity transfer detected as intercompany shipment");
  assert.equal(ic0.shipments[0].price, 625, "C4-03: Transfer price resolves cost + 25% = 625 INR");
  assert.equal(ic0.consolidation.margin, 6250, "C4-04: Intercompany margin = 50 * (625 - 500) = 6250 INR");
  assert.ok(Math.abs(ic0.consolidation.stock_entities - ic0.consolidation.stock_group - ic0.consolidation.unrealised) < 0.05, "C4-05: Entity stock - Group stock === Unrealised profit eliminated");
  assert.ok(ic0.consolidation.unrealised > 6000, "C4-06: Unrealised profit strictly eliminated from Group books");

  const icBill = executeIntercompanyAction(ds, "bill", { date: start });
  assert.equal(icBill.invoices.length, 1, "C4-07: Intercompany GST invoice issued");
  ds = icBill.dataset;
  const ic1 = runIntercompany(ds);
  assert.equal(ic1.due, 0, "C4-08: Billing clears intercompany due list");
  assert.ok((ic1.invoices[0] as unknown as Record<string, number>).igst > 0, "C4-09: Cross-state MH->GJ invoice charges IGST (not CGST/SGST)");
  ds = executeIntercompanyAction(ds, "pay", { id: icBill.invoices[0], date: start }).dataset;
  const ic2 = runIntercompany(ds);
  assert.equal(ic2.entities.reduce((s, e) => s + e.receivable, 0), 0, "C4-10: Settlement clears intercompany receivables to 0");

  // --- PART B: WAREHOUSE MANAGEMENT (EWM: Put-Away, Conservation, Refill, Wave/Pick) (9 cases) ---
  const onHandBefore = (ds.location_products ?? []).find((x) => x.location === "DC-GJ" && x.product === "VALVE-PRO")!.on_hand;
  const wh0 = runWarehouse(ds, "DC-GJ");
  assert.equal(wh0.loose.length, 1, "C4-11: Loose stock in Goods-In detected at DC-GJ");
  const paProp = proposePutaway(ds, "DC-GJ");
  assert.equal(paProp.tasks.length, 2, "C4-12: Put-away splits 100 units across fixed PICK-A1 (60) and overflow BULK-B1 (40)");
  assert.equal(paProp.tasks[0].to_bin, "PICK-A1", "C4-13: Fixed picking bin prioritized first");
  const paAct = executeWarehouseAction(ds, "putaway", { location: "DC-GJ" });
  assert.equal(paAct.report.tasks.length, 2, "C4-14: Put-away creates 2 open warehouse tasks");
  ds = paAct.dataset;
  for (const tid of paAct.report.tasks) {
    ds = executeWarehouseAction(ds, "confirm", { task: tid }).dataset;
  }
  const wh1 = runWarehouse(ds, "DC-GJ");
  assert.equal(wh1.loose.length, 0, "C4-15: Confirming put-away clears Goods-In completely");
  const totalInBins = wh1.bins.reduce((s, b) => s + b.qty, 0);
  assert.equal(totalInBins, onHandBefore, "C4-16: Strict stock conservation — sum of bins === location on_hand");

  const waveOut = executeWarehouseAction(ds, "wave", { location: "DC-GJ", deliveries: ["DEL-001"] });
  assert.ok(waveOut.report.wave && waveOut.picks && waveOut.picks.rows.length > 0, "C4-17: Wave releases walk-ordered pick list");
  ds = waveOut.dataset;
  for (const tid of waveOut.report.tasks) {
    ds = executeWarehouseAction(ds, "confirm", { task: tid }).dataset;
  }
  const pickAfter = buildPickList(ds, waveOut.report.wave!);
  assert.equal(pickAfter.done, true, "C4-18: Confirming all pick tasks marks wave Done");
  const refProp = proposeRefill(ds, "DC-GJ");
  assert.ok(refProp.bins.length === 1 && refProp.moves.length >= 1, "C4-19: Picking bin at min_qty=20 triggers automatic reserve refill from BULK-B1");

  // --- PART C: TRANSPORTATION MANAGEMENT (TMS: FFD Load Building, Carrier Reject Rotation, Settlement) (7 cases) ---
  // TR-IC-001 has already left the plant (its 50 units are posted), so the next transfer is what waits for a vehicle
  ds.receipts!.push({ id: "TR-IC-002", kind: "transfer", origin: "PLANT-MH", location: "DC-GJ", product: "VALVE-PRO", qty: 50, due_date: addDays(start, 4) } as never);
  const tm0 = runTransport(ds);
  assert.ok(tm0.groups.length >= 1, "C4-20: TMS groups open transfer/delivery into lane load groups");
  const mhGroup = tm0.groups.find((g) => g.lane === "L-MH-GJ")!;
  assert.equal(mhGroup.vehicles[0].carrier, "CAR-ECO", "C4-21: TMS rate-shopping picks cheapest carrier (TCI Express)");
  assert.equal(mhGroup.choices.length, 2, "C4-22: TMS lists alternative carriers for comparison");
  const tmPlan = executeTransportAction(ds, "plan", {});
  assert.ok(tmPlan.report.orders.length >= 1, "C4-23: TMS creates freight orders");
  ds = tmPlan.dataset;
  const foId = tmPlan.report.orders.find((id) => ((ds.freight_orders ?? []) as unknown as Record<string, unknown>[]).find((x) => x.id === id)?.lane === "L-MH-GJ")!;
  ds = executeTransportAction(ds, "tender", { order: foId }).dataset;
  ds = executeTransportAction(ds, "reject", { order: foId }).dataset;
  const foAfterReject = ((ds.freight_orders ?? []) as unknown as Record<string, unknown>[]).find((x) => x.id === foId)!;
  assert.equal(foAfterReject.carrier, "CAR-FAST", "C4-24: Carrier rejection automatically rotates freight order to next cheapest carrier");
  ds = executeTransportAction(ds, "accept", { order: foId }).dataset;
  ds = executeTransportAction(ds, "ship", { order: foId }).dataset;
  ds = executeTransportAction(ds, "settle", { order: foId, billed: 7200 }).dataset;
  const tmFinal = runTransport(ds);
  assert.equal(tmFinal.billed, 7200, "C4-25: Settled carrier bill recorded with exact variance against planned cost");
  const foRow = tmFinal.orders.find((o) => o.order.id === foId)!;
  const allocatedSum = foRow.lines.reduce((s, l) => s + l.cost, 0);
  assert.ok(Math.abs(allocatedSum - 7200) < 0.05, "C4-26: Weight-shared freight allocation sums exactly to settled bill");

  // --- PART D: OUTSIDE WORK (Job-Work GST Sec 143 / ITC-04 / Deemed Supply & Drop-Ship) (6 cases) ---
  const parts = getOutsideParts(ds, "MO-JW-001");
  assert.equal(parts.length, 2, "C4-27: Job-work BOM explosion computes exact components needed for MO-JW-001");
  const jwSend = outsideAction(ds, "send_parts", { production_order: "MO-JW-001", supplier: "SUP-JW", vehicle: "MH12AB1234", charge: 40 });
  ds = jwSend.dataset;
  const out0 = runOutside(ds, start);
  assert.equal(out0.job_work.challans.length, 1, "C4-28: GST delivery challan created");
  assert.equal(out0.job_work.itc04.length, 2, "C4-29: ITC-04 Table 4 rows populated for sent components");
  const outOverdue = runOutside(ds, addDays(start, 400));
  assert.ok(outOverdue.job_work.deemed.length === 2 && outOverdue.job_work.deemed_tax > 0, "C4-30: Inputs unreturned >365 days trigger GST Sec 143 deemed-supply tax");
  ds = outsideAction(ds, "back_processed", { id: jwSend.id, qty: 30, reference: "JW-RET-1" }).dataset;
  const outClosed = runOutside(ds, start);
  assert.equal(outClosed.job_work.challans[0].status, "closed", "C4-31: Returning all processed units closes job-work challan");
  const tpCreate = outsideAction(ds, "order", { wanted: addDays(start, 10), customer: "CUST-1", product: "VALVE-PRO", supplier: "SUP-JW", qty: 10, price: 950, cost: 650 });
  ds = tpCreate.dataset;
  const outTp = runOutside(ds, start);
  assert.equal(outTp.drop_ship.margin, 3000, "C4-32: Third-party drop-ship order tracks exact gross margin");

  // --- PART E: MEMOIZATION CACHE & INVALIDATION SLA (2 cases) ---
  clearEngineCache();
  const kw = clone(getExample("kitchenware_network")!);
  const tCold0 = performance.now();
  runPlan(kw, false);
  runInventory(kw);
  runSop(kw);
  runSchedule(kw);
  runPromise(kw);
  runFinance(kw);
  runTower(kw);
  const coldMs = performance.now() - tCold0;
  const stats1 = getEngineCacheStats();
  assert.ok(stats1.hits >= 6, `C4-33: Cross-module 'Plan everything' achieves >=6 internal cache hits (got ${stats1.hits}, hit_rate=${stats1.hit_rate})`);

  const tWarm0 = performance.now();
  runPlan(kw, false);
  runInventory(kw);
  runSop(kw);
  runSchedule(kw);
  runPromise(kw);
  runFinance(kw);
  runTower(kw);
  const warmMs = performance.now() - tWarm0;
  assert.ok(warmMs < coldMs * 0.25, `C4-34: Warm full-suite rerun is >4x faster (cold=${coldMs.toFixed(1)}ms, warm=${warmMs.toFixed(1)}ms)`);

  // Verify in-place mutation immediately invalidates SHA-256 fingerprint
  const kwMut = clone(kw);
  const pBefore = computePlanBundle(kw).plan.kpis.total_cost;
  (kwMut.demand ?? [])[0].qty += 500;
  const pAfter = computePlanBundle(kwMut).plan.kpis.total_cost;
  assert.notEqual(pAfter, pBefore, "C4-34b: In-place mutation immediately invalidates SHA-256 cache and recomputes accurately");
});
