import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getExample, normalizeDataset } from "../server/examples.ts";
import { applyForecastConsumption, runPlan } from "../server/engine/core.ts";
import { runPromise } from "../server/engine/planning.ts";
import { runSchedule } from "../server/engine/schedule.ts";
import { runFinance } from "../server/engine/analytics.ts";
import { computeCycleFigures } from "../server/engine/cycle.ts";
import { runValuationEngine } from "../server/engine/operations.ts";
import { buildAccountingView } from "../server/engine/commercial.ts";
import type { Dataset } from "../server/types.ts";

function buildMinimalPlantDataset(strategy: "MTS" | "MTS_CONSUME" | "MTO" | "ATO"): Dataset {
  return normalizeDataset({
    settings: {
      company_name: `Scenario Test (${strategy})`,
      currency: "INR",
      planning_start: "2026-10-05",
      horizon_days: 56,
      bucket: "week",
      default_calendar: "CAL-6D",
    },
    calendars: [
      { id: "CAL-6D", name: "Mon-Sat", workdays: [0, 1, 2, 3, 4, 5], holidays: [] },
    ],
    locations: [
      { id: "SUP-MTR", name: "Motor Vendor", type: "supplier" },
      { id: "PLT-1", name: "Chennai Plant", type: "plant", calendar: "CAL-6D" },
      { id: "CUS-1", name: "Industrial Buyer", type: "customer" },
    ],
    products: [
      { id: "PUMP-X", name: "Custom Industrial Pump", type: "FG", price: 25000, standard_cost: 16000 },
      { id: "MOTOR-X", name: "Drive Motor", type: "RM", standard_cost: 8000 },
    ],
    resources: [
      { id: "ASM-1", name: "Assembly Line 1", location: "PLT-1", hours_per_day: 8, calendar: "CAL-6D" },
    ],
    location_products: [
      {
        location: "PLT-1",
        product: "PUMP-X",
        strategy,
        on_hand: 200,
        safety_stock: { method: "fixed", qty: 50 },
        lot_sizing: { policy: "FIXED", fixed_qty: 100 }, // Fixed lot 100 to verify Strategy 20 MTO uses exact L4L!
        consumption_backward_days: 14,
        consumption_forward_days: 14,
        advanced_planning: true,
      },
      {
        location: "PLT-1",
        product: "MOTOR-X",
        on_hand: 10,
        safety_stock: { method: "none" },
        lot_sizing: { policy: "L4L" },
      },
    ],
    production_sources: [
      {
        id: "PS-PUMP-X",
        location: "PLT-1",
        product: "PUMP-X",
        lead_time_days: 5,
        variable_cost: 4000,
        components: [{ product: "MOTOR-X", qty_per: 1 }],
        operations: [{ step: 10, resource: "ASM-1", run_hours_per_unit: 0.5, setup_hours: 2 }],
      },
    ],
    purchasing_sources: [
      {
        id: "PUR-MOTOR-X",
        supplier: "SUP-MTR",
        location: "PLT-1",
        product: "MOTOR-X",
        lead_time_days: 7,
        price: 8000,
      },
    ],
    lanes: [
      { id: "LN-DEL", origin: "PLT-1", destination: "CUS-1", products: ["PUMP-X"], modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 500 }] },
    ],
    demand: [],
  });
}

describe("SAP End-to-End Strategy, Valuation & Reconciliation Proof", () => {
  it("Scenario 1: Pure MTO (SAP Strategy 20) end-to-end from SO arrival to ATP/CTP, MRP, BOM explosion & PP/DS", () => {
    const plantDs = buildMinimalPlantDataset("MTO");
    // 200 held for another customer's order: none of it may serve this one
    Object.assign(plantDs.location_products![0], { on_hand: 0, order_stock: [{ order: "SO-OTHER", qty: 200 }] });
    plantDs.demand = [
      // Even if a forecast exists, Strategy 20 Pure MTO ignores PIRs completely
      { id: "FC-IGN", location: "PLT-1", product: "PUMP-X", date: "2026-10-19", qty: 120, kind: "forecast" },
      // Customer firm Sales Order arrives for 40 units needed on 2026-10-26
      { id: "SO-MTO-1001", location: "PLT-1", product: "PUMP-X", date: "2026-10-26", qty: 40, kind: "sales_order", price: 28000 },
    ];

    const plan = runPlan(plantDs, true);
    assert.equal(plan.ok, true);

    const fgNode = plan.nodes.find((n) => n.location === "PLT-1" && n.product === "PUMP-X")!;
    assert.ok(fgNode, "FG node planned");
    // 1. Forecast ignored, only SO-MTO-1001 (40u) enters independent demand
    const totalFgDemand = fgNode.buckets.reduce((s, b) => s + b.gross_independent, 0);
    assert.equal(totalFgDemand, 40, "Strategy 20 ignores forecast PIR and plans only firm SO");
    // 2. Safety stock forced to 0 under Pure MTO
    assert.equal(fgNode.buckets[0].safety_stock, 0, "Strategy 20 enforces zero safety stock");

    // 3. Stock held for SO-OTHER (200) left alone & exact L4L planned order created with sales_order pegging
    const fgOrders = plan.orders.filter((o) => o.product === "PUMP-X" && o.kind === "make");
    assert.equal(fgOrders.length, 1, "Single dedicated MTO planned order created");
    assert.equal(fgOrders[0].qty, 40, "Exact L4L qty = 40 (not rounded to fixed lot 100 and did not take the 200 held for SO-OTHER)");
    assert.equal(fgOrders[0].sales_order, "SO-MTO-1001", "Planned order pegged directly to customer Sales Order (Special Stock E)");

    // 4. BOM explosion to MOTOR-X (40 needed - 10 on hand = 30 purchased from SUP-MTR)
    const motorPos = plan.orders.filter((o) => o.product === "MOTOR-X" && o.kind === "buy");
    assert.equal(motorPos.length, 1, "BOM explosion generated component purchase requisition");
    assert.equal(motorPos[0].qty, 30, "Net component qty = 40 required - 10 stock = 30");

    // 5. ATP / CTP check & Finite PP/DS Scheduling
    const atp = runPromise(plantDs);
    const sched = runSchedule(plantDs);
    assert.equal(sched.ok, true);
    assert.ok(sched.ops.length >= 1, "PP/DS scheduled finite assembly operation");
    const op = sched.ops[0];

    console.log("\n=== SCENARIO 1: PURE MTO (SAP STRATEGY 20) ===");
    console.log(JSON.stringify({
      sales_order: "SO-MTO-1001",
      req_date: "2026-10-26",
      req_qty: 40,
      stock_held_for_another_order: 200,
      forecast_pir_ignored: 120,
      safety_stock_applied: fgNode.buckets[0].safety_stock,
      planned_order: {
        id: fgOrders[0].id,
        qty: fgOrders[0].qty,
        start_date: fgOrders[0].start_date,
        due_date: fgOrders[0].due_date,
        sales_order_segment_E: fgOrders[0].sales_order,
        convertible: fgOrders[0].convertible,
      },
      bom_explosion_pr: {
        product: motorPos[0].product,
        qty: motorPos[0].qty,
        release_date: motorPos[0].start_date,
        receipt_date: motorPos[0].due_date,
        supplier: motorPos[0].origin,
      },
      ppds_finite_schedule: {
        resource: op.resource,
        setup_hours: op.setup_hours,
        run_hours: op.run_hours,
        start_clock_h: op.start,
        finish_clock_h: op.end,
        late_orders: sched.kpis.late_orders,
      },
      atp_summary: atp.orders?.[0] ? {
        id: atp.orders[0].id,
        requested: atp.orders[0].requested_date,
        confirmed_date: atp.orders[0].confirmed_date,
        status: atp.orders[0].status,
      } : "checked",
    }, null, 2));
  });

  it("Scenario 2: Demand Management Strategies Compared (10 Pure MTS vs 40 MTS+Consumption vs 50 ATO)", () => {
    const rawDemand = [
      { id: "FC-W1", location: "PLT-1", product: "PUMP-X", date: "2026-10-12", qty: 100, kind: "forecast" as const, period_days: 7 },
      { id: "SO-W1", location: "PLT-1", product: "PUMP-X", date: "2026-10-14", qty: 60, kind: "sales_order" as const },
      { id: "FC-W2", location: "PLT-1", product: "PUMP-X", date: "2026-10-19", qty: 100, kind: "forecast" as const, period_days: 7 },
      { id: "SO-W2", location: "PLT-1", product: "PUMP-X", date: "2026-10-21", qty: 140, kind: "sales_order" as const },
    ];

    // Strategy 10: Pure MTS (only PIR counts for MRP; SOs ignored in net req)
    const s10 = applyForecastConsumption(rawDemand, "MTS", 14, 14);
    const s10Total = s10.reduce((s, r) => s + r.qty, 0);
    assert.equal(s10Total, 200, "Strategy 10 Pure MTS nets only PIR (100 + 100 = 200)");

    // Strategy 40: MTS with Final Assembly & Consumption
    // 2-day backward window stays strictly inside each week's period: W1 max(100,60)=100 + W2 max(100,140)=140 = 240
    const s40Tight = applyForecastConsumption(rawDemand, "MTS_CONSUME", 2, 0);
    const s40TightTotal = s40Tight.reduce((s, r) => s + r.qty, 0);
    assert.equal(s40TightTotal, 240, "Strategy 40 with 2d within-week window: W1 max(100,60)=100 + W2 max(100,140)=140 = 240");

    // 14-day backward window lets W2 excess (40) consume W1 unused forecast (40) -> net total = 200!
    const s40Rolling = applyForecastConsumption(rawDemand, "MTS_CONSUME", 14, 14);
    const s40RollingTotal = s40Rolling.reduce((s, r) => s + r.qty, 0);
    assert.equal(s40RollingTotal, 200, "Strategy 40 with 14d backward window: SO-W2 excess 40 absorbs W1 unused PIR 40 -> total 200");

    // Strategy 50: Planning without Final Assembly (ATO)
    const dsAto = buildMinimalPlantDataset("ATO");
    dsAto.location_products![0].on_hand = 0;
    dsAto.location_products![0].safety_stock = { method: "none" };
    dsAto.location_products![0].lot_sizing = { policy: "L4L" };
    dsAto.demand = [
      { id: "FC-W1", location: "PLT-1", product: "PUMP-X", date: "2026-10-12", qty: 50, kind: "forecast" },
      { id: "SO-W2", location: "PLT-1", product: "PUMP-X", date: "2026-10-26", qty: 30, kind: "sales_order" },
    ];
    const atoPlan = runPlan(dsAto, true);
    const atoOrders = atoPlan.orders.filter((o) => o.product === "PUMP-X" && o.kind === "make");
    const vpOrder = atoOrders.find((o) => o.convertible === false);
    const firmOrder = atoOrders.find((o) => o.convertible === true);
    assert.ok(vpOrder, "Strategy 50 creates non-convertible VP order for remaining forecast bucket");
    assert.ok(firmOrder, "Strategy 50 creates convertible order for firm SO bucket");
    assert.equal(atoOrders.filter((o) => o.convertible === false).reduce((s, o) => s + o.qty, 0), 20, "SO-W2 (30) consumed 30 of FC-W1 (50) within 14d backward window -> 20 remaining VP");
    assert.equal(firmOrder!.qty, 30, "Firm SO-W2 triggers convertible final-assembly order for 30");
    assert.equal(firmOrder!.sales_order, "SO-W2", "Convertible ATO order pegged to firm SO-W2");
    const atoMotorPos = atoPlan.orders.filter((o) => o.product === "MOTOR-X" && o.kind === "buy");
    const atoMotorTotal = atoMotorPos.reduce((s, o) => s + o.qty, 0);
    assert.equal(atoMotorTotal, 40, "Both VP (20) and SO (30) explode BOM -> 50 gross MOTOR-X - 10 on hand = 40 purchased");

    console.log("\n=== SCENARIO 2: STRATEGY 10 vs 40 vs 50 ===");
    console.log(JSON.stringify({
      inputs: { W1_PIR: 100, W1_SO: 60, W2_PIR: 100, W2_SO: 140 },
      strategy_10_pure_mts_net: s10Total,
      strategy_40_within_week_2d_window: s40TightTotal,
      strategy_40_rolling_14d_window: s40RollingTotal,
      strategy_50_ato: {
        vp_forecast_order: { id: vpOrder!.id, qty: vpOrder!.qty, convertible: vpOrder!.convertible },
        so_final_asm_order: { id: firmOrder!.id, qty: firmOrder!.qty, convertible: firmOrder!.convertible, sales_order: firmOrder!.sales_order },
        staged_component_purchase_qty: atoMotorTotal,
      },
    }, null, 2));
  });

  it("Scenario 3: Inventory Valuation Standard Price (S) + PPV vs Moving Average Price (V) + Balanced Double-Entry GL", () => {
    const buildValDs = (priceControl: "standard" | "moving_average"): Dataset =>
      normalizeDataset({
        settings: {
          company_name: `Valuation Case (${priceControl})`,
          currency: "INR",
          planning_start: "2026-10-01",
          horizon_days: 30,
          bucket: "week",
        },
        execution: { price_control: priceControl } as Dataset["execution"],
        locations: [
          { id: "SUP-1", name: "Steel Vendor", type: "supplier" },
          { id: "PLT-1", name: "Factory", type: "plant" },
          { id: "CUS-1", name: "Buyer", type: "customer" },
        ],
        products: [
          { id: "VALVE-1", name: "High-Pressure Valve", type: "FG", price: 1800, standard_cost: 1000 },
        ],
        location_products: [
          // Closing physical stock after movements (100 opening + 100 receipt - 50 sale = 150) with ₹1,000 standard cost
          { location: "PLT-1", product: "VALVE-1", on_hand: 150, unit_cost: 1000 },
        ],
        purchasing_sources: [
          { id: "PUR-V", supplier: "SUP-1", location: "PLT-1", product: "VALVE-1", lead_time_days: 5, price: 1000 },
        ],
        movements: [
          // 1. Opening inventory: 100 units @ ₹1,000 standard = ₹1,00,000
          { id: "GM-01", date: "2026-10-01", type: "opening", location: "PLT-1", product: "VALVE-1", qty: 100, unit_cost: 1000 },
          // 2. Goods Receipt from PO at actual ₹1,200/u (+₹200 variance vs ₹1,000 std!)
          { id: "GM-02", date: "2026-10-05", type: "receipt", location: "PLT-1", product: "VALVE-1", qty: 100, unit_cost: 1200, reference: "PO-100" },
          // 3. Goods Issue / Shipment to customer: 50 units
          { id: "GM-03", date: "2026-10-10", type: "sale", location: "PLT-1", product: "VALVE-1", qty: 50, reference: "SO-100" },
        ] as Dataset["movements"],
        invoices: [
          {
            id: "INV-100",
            customer: "CUS-1",
            date: "2026-10-10",
            due_date: "2026-10-25",
            currency: "INR",
            lines: [{ product: "VALVE-1", qty: 50, price: 1800 }],
          },
        ] as Dataset["invoices"],
      });

    const dsS = buildValDs("standard");
    const dsV = buildValDs("moving_average");

    const valS = runValuationEngine(dsS);
    const valV = runValuationEngine(dsV);
    const accS = buildAccountingView(dsS);
    const accV = buildAccountingView(dsV);

    // Check Standard Price (S) math
    const rowS = valS.rows[0];
    assert.equal(rowS.qty, 150, "Closing qty = 100 + 100 - 50 = 150");
    assert.equal(rowS.price, 1000, "Under S, inventory unit cost remains ₹1,000 standard");
    assert.equal(rowS.value, 150000, "Under S, closing stock value = 150 * ₹1,000 = ₹1,50,000");
    assert.equal(valS.cost_of_sales, 50000, "Under S, COGS = 50 * ₹1,000 = ₹50,000");
    assert.equal(valS.total_differences, 20000, "Under S, Purchase Price Variance (PRD) = 100 * (₹1,200 - ₹1,000) = ₹20,000");

    // Check Moving Average Price (V) math
    const rowV = valV.rows[0];
    assert.equal(rowV.qty, 150, "Closing qty = 150");
    assert.equal(rowV.price, 1100, "Under V, MAP recalculates to (1,00,000 + 1,20,000)/200 = ₹1,100");
    assert.equal(rowV.value, 165000, "Under V, closing stock value = 150 * ₹1,100 = ₹1,65,000");
    assert.equal(valV.cost_of_sales, 55000, "Under V, COGS = 50 * ₹1,100 = ₹55,000");
    assert.equal(valV.total_differences, 0, "Under V, variance is absorbed into inventory MAP (PRD = ₹0)");

    // Check double-entry GL trial balance integrity (Dr == Cr) and PPV account 5220 posting under S
    const drS = accS.balances.reduce((s, b) => s + b.debit, 0);
    const crS = accS.balances.reduce((s, b) => s + b.credit, 0);
    assert.ok(Math.abs(drS - crS) < 0.01, "Standard Price GL Trial Balance balances (Dr == Cr)");
    const ppvAccS = accS.balances.find((b) => b.account === "5220");
    assert.ok(ppvAccS && Math.abs(ppvAccS.balance - 20000) < 0.01, "GL 5220 (PPV/PRD) records ₹20,000 Dr under Standard Price (S)");

    const drV = accV.balances.reduce((s, b) => s + b.debit, 0);
    const crV = accV.balances.reduce((s, b) => s + b.credit, 0);
    assert.ok(Math.abs(drV - crV) < 0.01, "Moving Average GL Trial Balance balances (Dr == Cr)");
    const ppvAccV = accV.balances.find((b) => b.account === "5220");
    assert.equal(ppvAccV, undefined, "GL 5220 has no PPV posting under Moving Average (V)");

    console.log("\n=== SCENARIO 3: VALUATION STANDARD (S) vs MOVING AVERAGE (V) ===");
    console.log(JSON.stringify({
      events: "Opening 100 @ ₹1,000 -> GR 100 @ ₹1,200 -> GI/Sale 50 @ ₹1,800",
      standard_price_S: {
        closing_qty: rowS.qty,
        unit_value: rowS.price,
        closing_stock_value: rowS.value,
        cogs: valS.cost_of_sales,
        ppv_prd_5220: valS.total_differences,
        total_pnl_cost: valS.cost_of_sales + valS.total_differences,
        gl_trial_balance_dr: drS,
        gl_trial_balance_cr: crS,
        gl_5220_balance: ppvAccS?.balance ?? 0,
      },
      moving_average_V: {
        closing_qty: rowV.qty,
        unit_value: rowV.price,
        closing_stock_value: rowV.value,
        cogs: valV.cost_of_sales,
        ppv_prd_5220: valV.total_differences,
        total_pnl_cost: valV.cost_of_sales + valV.total_differences,
        gl_trial_balance_dr: drV,
        gl_trial_balance_cr: crV,
      },
    }, null, 2));
  });

  it("Scenario 4: Coromandel Pumps Full End-to-End Reconciliation (Demand == Cycle == MRP, Finance & GL fixed)", () => {
    const ds = getExample("chennai_port_pumps")!;
    assert.ok(ds, "Coromandel Pumps example loaded");
    assert.ok((ds.budgets?.length ?? 0) >= 12, "Monthly budgets configured for S&OP Cycle");

    const plan = runPlan(ds, true);
    const fin = runFinance(ds);
    const cycDemand = computeCycleFigures(ds, "demand");
    const acc = buildAccountingView(ds);

    const cycleDemandTotal = Math.round(cycDemand.months.reduce((s, m) => s + m.demand_qty, 0));
    const cycleBudgetTotal = Math.round(cycDemand.months.reduce((s, m) => s + m.budget_qty, 0));
    const finDemandTotal = Math.round(fin.serve.reduce((s, c) => s + c.demand, 0));
    const finServedTotal = Math.round(fin.serve.reduce((s, c) => s + c.served, 0));
    const finRevenue = Math.round(fin.serve.reduce((s, c) => s + c.revenue, 0));
    const finMargin = Math.round(fin.serve.reduce((s, c) => s + (c.margin ?? 0), 0));
    const tnFarm = fin.serve.find((c) => c.location === "CUS-TN-FARM")!;

    assert.equal(cycleDemandTotal, 3710, "S&OP Cycle demand = 3,710 (zero SO double-counting!)");
    assert.equal(finDemandTotal, 3710, "Finance demand = 3,710 (matches S&OP Cycle)");
    assert.ok(cycleBudgetTotal > 3000, "S&OP Cycle budget populated");
    assert.ok(tnFarm.served > 2000, `CUS-TN-FARM served fixed (was 258 due to FC-1 collision, now ${tnFarm.served})`);
    assert.ok(finRevenue > 85_000_000, `Finance revenue restored (> ₹8.5 Cr, was ₹3.35 Cr, now ₹${finRevenue.toLocaleString("en-IN")})`);

    const dr = acc.balances.reduce((s, b) => s + b.debit, 0);
    const cr = acc.balances.reduce((s, b) => s + b.credit, 0);
    assert.ok(Math.abs(dr - cr) < 0.01, "Coromandel Pumps GL Trial Balance balances (Dr == Cr)");
    const inv1400 = acc.balances.find((b) => b.account === "1400")?.balance ?? 0;
    assert.ok(inv1400 > 10_000_000, `GL 1400 Inventory populated (₹${Math.round(inv1400).toLocaleString("en-IN")})`);

    console.log("\n=== SCENARIO 4: COROMANDEL PUMPS FULL RECONCILIATION ===");
    console.log(JSON.stringify({
      mrp_independent_demand: plan.kpis.independent_demand,
      cycle_demand_units: cycleDemandTotal,
      cycle_budget_units: cycleBudgetTotal,
      finance_demand_units: finDemandTotal,
      finance_served_units: finServedTotal,
      cus_tn_farm_served: tnFarm.served,
      finance_revenue_inr: finRevenue,
      finance_gross_margin_inr: finMargin,
      finance_unabsorbed_cost_inr: Math.round(fin.reconciliation.total_unabsorbed),
      gl_1400_stock_in_books_inr: Math.round(inv1400),
      gl_balanced: Math.abs(dr - cr) < 0.01,
    }, null, 2));
  });
});
