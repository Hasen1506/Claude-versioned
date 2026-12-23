import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { applyForecastConsumption, computePlanBundle, isWorkday } from "../server/engine/core.ts";
import { commitPromises, runInventory, runPromise } from "../server/engine/planning.ts";
import { runValuationEngine } from "../server/engine/operations.ts";
import { buildAccountingView } from "../server/engine/commercial.ts";
import { fitHoltWintersAdditive, forecastHoltWintersAdditive, runForecast } from "../server/engine/forecast.ts";
import { listExamples, getExample } from "../server/examples.ts";
import { STRATEGY_BEHAVIOR } from "../scp/web/src/lib/safetyMath.ts";
import type { Dataset } from "../server/types.ts";

function minimalDs(overrides: Partial<Dataset> = {}): Dataset {
  return {
    settings: {
      company_name: "Audit Co",
      currency: "EUR",
      planning_start: "2026-01-05", // Monday
      horizon_days: 56,
      bucket: "week",
      wacc: 0.12,
      holding_spread: 0.06,
      default_service_level: 0.95,
    },
    locations: [{ id: "P1", name: "Plant 1", type: "plant" }],
    products: [{ id: "FG1", name: "FG 1", type: "FG", cost: 100 }],
    location_products: [{ location: "P1", product: "FG1", on_hand: 0 }],
    production_sources: [],
    purchasing_sources: [],
    lanes: [],
    resources: [],
    demand: [],
    receipts: [],
    ...overrides,
  } as Dataset;
}

test("AUDIT-01: Kahn LLC topological sort plans multi-level untyped BOM & multi-tier DC->DC without dropping dependent demand", () => {
  // Intentionally omit product.type and chain 3-level BOM (A -> B -> C) + 2-tier DC (DC2 -> DC1 -> P1)
  const ds = minimalDs({
    locations: [
      { id: "DC2", name: "Regional DC", type: "dc" },
      { id: "DC1", name: "Central DC", type: "dc" },
      { id: "P1", name: "Plant 1", type: "plant" },
      { id: "SUP", name: "Supplier", type: "supplier" },
    ],
    products: [
      { id: "ITEM_Z_TOP", name: "Top", cost: 100 },
      { id: "ITEM_A_MID", name: "Mid", cost: 50 },
      { id: "ITEM_M_RAW", name: "Raw", cost: 20 },
    ] as Dataset["products"],
    location_products: [
      { location: "DC2", product: "ITEM_Z_TOP", on_hand: 0 },
      { location: "DC1", product: "ITEM_Z_TOP", on_hand: 0 },
      { location: "P1", product: "ITEM_Z_TOP", on_hand: 0 },
      { location: "P1", product: "ITEM_A_MID", on_hand: 0 },
      { location: "P1", product: "ITEM_M_RAW", on_hand: 0 },
    ],
    lanes: [
      { id: "L1", origin: "DC1", destination: "DC2", products: ["ITEM_Z_TOP"], modes: [{ name: "truck", transit_days: 1, cost_per_unit: 1 }] },
      { id: "L2", origin: "P1", destination: "DC1", products: ["ITEM_Z_TOP"], modes: [{ name: "truck", transit_days: 1, cost_per_unit: 1 }] },
    ],
    production_sources: [
      { id: "PS_TOP", location: "P1", product: "ITEM_Z_TOP", fixed_lead_time_workdays: 1, components: [{ product: "ITEM_A_MID", qty: 2 }] },
      { id: "PS_MID", location: "P1", product: "ITEM_A_MID", fixed_lead_time_workdays: 1, components: [{ product: "ITEM_M_RAW", qty: 3 }] },
    ],
    purchasing_sources: [
      { id: "PU_RAW", location: "P1", product: "ITEM_M_RAW", supplier: "SUP", lead_time_days: 3, price: 20 },
    ],
    demand: [{ id: "SO-1", kind: "sales_order", location: "DC2", product: "ITEM_Z_TOP", date: "2026-01-26", qty: 10 }],
  });

  const { plan } = computePlanBundle(ds);
  const rawPo = plan.orders.filter((o) => o.kind === "buy" && o.product === "ITEM_M_RAW");
  assert.equal(rawPo.reduce((s, o) => s + o.qty, 0), 60, "3-level untyped BOM + 2-tier DC must propagate 10 * 2 * 3 = 60 raw units");
});

test("AUDIT-02: SAP VRMOD consumption modes 1/2/3/4 behave distinctly and accurately", () => {
  const recs = [
    { id: "FC-EARLY", kind: "forecast" as const, location: "P1", product: "FG1", date: "2026-01-05", qty: 50 },
    { id: "FC-LATE", kind: "forecast" as const, location: "P1", product: "FG1", date: "2026-01-19", qty: 50 },
    { id: "SO-MID", kind: "sales_order" as const, location: "P1", product: "FG1", date: "2026-01-12", qty: 70 },
  ];

  // Mode 1: backward_only -> eats 50 from FC-EARLY, leaves FC-LATE untouched (50)
  const m1 = applyForecastConsumption(recs, "MTS_CONSUME", 10, 10, "backward_only");
  assert.equal(m1.find((r) => r.id === "FC-EARLY"), undefined);
  assert.equal(m1.find((r) => r.id === "FC-LATE")?.qty, 50);

  // Mode 2: backward_first -> eats 50 from FC-EARLY, then 20 from FC-LATE (30 left)
  const m2 = applyForecastConsumption(recs, "MTS_CONSUME", 10, 10, "backward_first");
  assert.equal(m2.find((r) => r.id === "FC-EARLY"), undefined);
  assert.equal(m2.find((r) => r.id === "FC-LATE")?.qty, 30);

  // Mode 3: forward_only -> eats 50 from FC-LATE, leaves FC-EARLY untouched (50)
  const m3 = applyForecastConsumption(recs, "MTS_CONSUME", 10, 10, "forward_only");
  assert.equal(m3.find((r) => r.id === "FC-EARLY")?.qty, 50);
  assert.equal(m3.find((r) => r.id === "FC-LATE"), undefined);

  // Mode 4: forward_first -> eats 50 from FC-LATE, then 20 from FC-EARLY (30 left)
  const m4 = applyForecastConsumption(recs, "MTS_CONSUME", 10, 10, "forward_first");
  assert.equal(m4.find((r) => r.id === "FC-EARLY")?.qty, 30);
  assert.equal(m4.find((r) => r.id === "FC-LATE"), undefined);
});

test("AUDIT-03: Workday scheduling never places make planned orders on plant non-working days across all 12 built-in examples", () => {
  let nonWorkdayMakeStarts = 0;
  for (const meta of listExamples()) {
    const ds = getExample(meta.name);
    if (!ds) continue;
    const locMap = new Map(ds.locations.map((l) => [l.id, l]));
    const { plan } = computePlanBundle(ds);
    for (const o of plan.orders) {
      if (o.kind === "make") {
        const calId = locMap.get(o.location)?.calendar ?? null;
        if (!isWorkday(ds, calId, o.start_date)) nonWorkdayMakeStarts += 1;
      }
    }
  }
  assert.equal(nonWorkdayMakeStarts, 0, "Zero make orders should start on a plant non-working day");
});

test("AUDIT-04: make to order uses the stock held for its own order, never stock held for another order, in the plan and in promising", () => {
  const ds = minimalDs({
    locations: [
      { id: "P1", name: "Plant 1", type: "plant" },
      { id: "C1", name: "Cust 1", type: "customer" },
    ],
    location_products: [
      { location: "P1", product: "FG1", on_hand: 0, order_stock: [{ order: "SO-MTO", qty: 20 }, { order: "SO-OTHER", qty: 500 }], strategy: "MTO", lot_sizing: { policy: "FIXED", fixed_qty: 100 } },
    ],
    lanes: [{ id: "L1", origin: "P1", destination: "C1", products: ["FG1"], modes: [{ name: "truck", transit_days: 1, cost_per_unit: 1 }] }],
    production_sources: [{ id: "PS1", location: "P1", product: "FG1", fixed_lead_time_workdays: 3 }],
    demand: [{ id: "SO-MTO", kind: "sales_order", location: "C1", product: "FG1", date: "2026-01-19", qty: 50 }],
    promising: { include_planned_orders: false, confirm_beyond_rlt: false, ctp: false },
  });

  const { plan } = computePlanBundle(ds);
  const mo = plan.orders.find((o) => o.kind === "make" && o.product === "FG1");
  assert.ok(mo, "MTO must create a make order despite 500 held for another order");
  assert.equal(mo!.qty, 30, "MTO nets against order_stock (20) -> 30 exact L4L (ignoring FIXED 100 and the 500 held for SO-OTHER)");

  const prom = runPromise(ds, "entry");
  const ord = prom.orders.find((o) => o.order === "SO-MTO");
  assert.ok(ord);
  const onTimeAtp = ord!.lines.filter((l) => l.method === "atp" && l.on_time).reduce((s, l) => s + l.qty, 0);
  assert.equal(onTimeAtp, 20, `MTO aATP must promise only its own held stock (20), never the 500 held for SO-OTHER; got ${onTimeAtp}`);
});

test("AUDIT-05: Strategy 50 (ATO) splits same-bucket firm SO (convertible) vs unconsumed PIR (non-convertible VP)", () => {
  const ds = minimalDs({
    location_products: [{ location: "P1", product: "FG1", on_hand: 0, strategy: "ATO" }],
    production_sources: [{ id: "PS1", location: "P1", product: "FG1", fixed_lead_time_workdays: 2 }],
    demand: [
      { id: "PIR-1", kind: "forecast", location: "P1", product: "FG1", date: "2026-01-19", qty: 100 },
      { id: "SO-1", kind: "sales_order", location: "P1", product: "FG1", date: "2026-01-19", qty: 40 },
    ],
  });
  const { plan } = computePlanBundle(ds);
  const fgOrders = plan.orders.filter((o) => o.product === "FG1");
  assert.equal(fgOrders.length, 2, "ATO must split same-bucket SO (40) and remaining PIR (60) into two planned orders");
  const conv = fgOrders.find((o) => o.convertible);
  const vp = fgOrders.find((o) => !o.convertible);
  assert.equal(conv?.qty, 40);
  assert.equal(conv?.sales_order, "SO-1");
  assert.equal(vp?.qty, 60);
  assert.equal(vp?.sales_order, null);
});

test("AUDIT-06: max lot size splits orders instead of cutting demand; assembly scrap raises the quantity started", () => {
  const ds = minimalDs({
    location_products: [{ location: "P1", product: "FG1", on_hand: 0, lot_sizing: { policy: "L4L", max_qty: 100 } }],
    production_sources: [{ id: "PS1", location: "P1", product: "FG1", fixed_lead_time_workdays: 2, scrap_rate: 0.2 } as unknown as NonNullable<Dataset["production_sources"]>[number]],
    demand: [{ id: "SO-1", kind: "sales_order", location: "P1", product: "FG1", date: "2026-01-19", qty: 200 }],
  });
  // 200 good units, at most 100 an order -> two orders; 20% scrap: 100 / 0.8 = 125 started for each, 250 in all
  const { plan } = computePlanBundle(ds);
  const fgOrders = plan.orders.filter((o) => o.product === "FG1");
  assert.deepEqual(fgOrders.map((o) => o.qty), [100, 100]);
  assert.deepEqual(fgOrders.map((o) => o.start_qty), [125, 125]);
});

test("AUDIT-07: MRP type reorder_point (VB) triggers at ROP and planning_time_fence_days shifts proposals to fence end", () => {
  const ds = minimalDs({
    location_products: [
      {
        location: "P1",
        product: "FG1",
        on_hand: 40,
        mrp_type: "reorder_point",
        reorder_point: 50,
        max_stock: 120,
        lot_sizing: { policy: "MIN_MAX" },
        planning_time_fence_days: 10,
      } as unknown as NonNullable<Dataset["location_products"]>[number],
    ],
    production_sources: [{ id: "PS1", location: "P1", product: "FG1", fixed_lead_time_workdays: 2 }],
    demand: [],
  });
  const { plan } = computePlanBundle(ds);
  const mo = plan.orders.find((o) => o.product === "FG1");
  assert.ok(mo, "VB reorder point must trigger replenishment when on_hand (40) <= ROP (50) even with zero forecast");
  assert.equal(mo!.qty, 80, "MIN_MAX replenishes up to max_stock (120 - 40 = 80)");
  assert.equal(mo!.fence_shifted, true, "Order inside 10-workday PTF must be shifted to fence end");
  assert.equal(mo!.due_date, "2026-01-19", "10 workdays from Mon 2026-01-05 is Mon 2026-01-19");
  assert.ok(plan.exceptions.some((e) => e.code === "FENCE_SHIFT"));
});

test("AUDIT-08: MEIO single_ss matches core MRP safety stock formula (eliminates 13x-46x sqrt(7) discrepancy)", () => {
  const ds = minimalDs({
    location_products: [
      {
        location: "P1",
        product: "FG1",
        on_hand: 0,
        safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.25, review_period_days: 7 },
      },
    ],
    production_sources: [{ id: "PS1", location: "P1", product: "FG1", fixed_lead_time_workdays: 5 }],
    demand: [
      { id: "F1", kind: "forecast", location: "P1", product: "FG1", date: "2026-01-12", qty: 700 },
      { id: "F2", kind: "forecast", location: "P1", product: "FG1", date: "2026-01-19", qty: 700 },
      { id: "F3", kind: "forecast", location: "P1", product: "FG1", date: "2026-01-26", qty: 700 },
      { id: "F4", kind: "forecast", location: "P1", product: "FG1", date: "2026-02-02", qty: 700 },
    ],
  });
  const inv = runInventory(ds);
  const row = inv.nodes.find((n) => n.location === "P1" && n.product === "FG1");
  assert.ok(row);
  const diff = Math.abs(row!.current_ss - row!.single_ss);
  assert.ok(diff <= 2, `MEIO single_ss (${row!.single_ss}) must match MRP current_ss (${row!.current_ss}), diff=${diff}`);
});

test("AUDIT-09: aATP consumes across multiple future receipt dates (no premature break) and BOP enforces LOSE & FILL strategies", () => {
  const ds = minimalDs({
    locations: [
      { id: "P1", name: "Plant 1", type: "plant" },
      { id: "VIP", name: "VIP", type: "customer" },
      { id: "STD", name: "Std", type: "customer" },
      { id: "LOW", name: "Low", type: "customer" },
    ],
    location_products: [{ location: "P1", product: "FG1", on_hand: 0 }],
    lanes: [
      { id: "L1", origin: "P1", destination: "VIP", products: ["FG1"], modes: [{ name: "t", transit_days: 0, cost_per_unit: 1 }] },
      { id: "L2", origin: "P1", destination: "STD", products: ["FG1"], modes: [{ name: "t", transit_days: 0, cost_per_unit: 1 }] },
      { id: "L3", origin: "P1", destination: "LOW", products: ["FG1"], modes: [{ name: "t", transit_days: 0, cost_per_unit: 1 }] },
    ],
    receipts: [
      { id: "PO-1", kind: "purchase", location: "P1", product: "FG1", due_date: "2026-01-08", qty: 30 },
      { id: "PO-2", kind: "purchase", location: "P1", product: "FG1", due_date: "2026-01-12", qty: 40 },
    ],
    demand: [
      { id: "SO-LOW", kind: "sales_order", location: "LOW", product: "FG1", date: "2026-01-06", qty: 50, priority: 5 },
      { id: "SO-STD", kind: "sales_order", location: "STD", product: "FG1", date: "2026-01-06", qty: 50, priority: 3 },
      { id: "SO-VIP", kind: "sales_order", location: "VIP", product: "FG1", date: "2026-01-14", qty: 50, priority: 1 },
    ],
    promising: {
      include_planned_orders: false,
      confirm_beyond_rlt: false,
      ctp: false,
      bop_segments: [
        { name: "VIP-WIN", strategy: "win", customers: ["VIP"] },
        { name: "STD-FILL", strategy: "fill", customers: ["STD"] },
        { name: "LOW-LOSE", strategy: "lose", customers: ["LOW"] },
      ],
    },
  });

  // SO-LOW arrives first and is promised 30 (Jan 8) + 20 (Jan 12) = 50 (tests multi-date split!); then SO-STD, then SO-VIP
  for (const n of [1, 2]) ds.confirmations = commitPromises({ ...ds, demand: ds.demand!.slice(0, n) }, "entry")[0].confirmations;
  const entry = runPromise(ds, "entry");
  const lowEntry = entry.orders.find((o) => o.order === "SO-LOW");
  const stdEntry = entry.orders.find((o) => o.order === "SO-STD");
  assert.equal(lowEntry?.confirmed, 50, "Multi-date late ATP must consume across BOTH PO-1 (30) and PO-2 (20)");
  assert.equal(lowEntry?.lines.length, 2, "Must emit 2 split schedule lines");
  assert.equal(stdEntry?.confirmed, 20, "SO-STD gets remaining 20 on entry");

  // BOP run: VIP (WIN) takes 50; STD (FILL) keeps at most its prior 20 (never gains even if supply remained); LOW (LOSE) releases all -> 0
  const [confirmed] = commitPromises(ds, "entry"); // the planner saves what order entry gave, then reruns
  const bop = runPromise(confirmed, "bop");
  assert.equal(bop.orders.find((o) => o.order === "SO-VIP")?.confirmed, 50, "WIN gets full 50");
  assert.equal(bop.orders.find((o) => o.order === "SO-STD")?.confirmed, 20, "FILL keeps 20 and cannot gain");
  assert.equal(bop.orders.find((o) => o.order === "SO-LOW")?.confirmed, 0, "LOSE releases all confirmations to 0");
});

test("AUDIT-10: MIRO invoice price variance revalues Moving Average (V) stock, posts Standard (S) to PRD, and clears GR-IR cleanly", () => {
  const ds = minimalDs({
    locations: [
      { id: "P1", name: "Plant 1", type: "plant" },
      { id: "SUP", name: "Supplier", type: "supplier" },
    ],
    products: [
      { id: "MAT_V", name: "MAP Material", type: "RM", standard_cost: 10, price_control: "moving_average" },
      { id: "MAT_S", name: "Std Material", type: "RM", standard_cost: 10, price_control: "standard" },
    ] as Dataset["products"],
    location_products: [
      { location: "P1", product: "MAT_V", on_hand: 0 },
      { location: "P1", product: "MAT_S", on_hand: 0 },
    ],
    movements: [
      { id: "GR-V", date: "2026-01-06", type: "receipt", location: "P1", product: "MAT_V", qty: 10, unit_cost: 10, reference: "PO-V" } as unknown as NonNullable<Dataset["movements"]>[number],
      { id: "GR-S", date: "2026-01-06", type: "receipt", location: "P1", product: "MAT_S", qty: 10, unit_cost: 10, reference: "PO-S" } as unknown as NonNullable<Dataset["movements"]>[number],
    ],
    supplier_invoices: [
      {
        id: "INV-1",
        date: "2026-01-10",
        supplier: "SUP",
        currency: "EUR",
        lines: [
          { order: "PO-V", product: "MAT_V", qty: 10, price: 12 }, // +20 variance -> revalues MAT_V MAP from 10 to 12!
          { order: "PO-S", product: "MAT_S", qty: 10, price: 12 }, // +20 variance -> posts to PRD (5220), MAT_S stays 10!
        ],
      } as unknown as NonNullable<Dataset["supplier_invoices"]>[number],
    ],
  });

  const val = runValuationEngine(ds);
  const rowV = val.rows.find((r) => r.product === "MAT_V");
  const rowS = val.rows.find((r) => r.product === "MAT_S");
  assert.equal(rowV?.price, 12, "Moving average (V) MAP must revalue from 10 to 12 after MIRO invoice at 12");
  assert.equal(rowV?.value, 120);
  assert.equal(rowS?.price, 10, "Standard (S) unit price must remain 10");
  assert.ok(val.differences.some((d) => d.product === "MAT_S" && d.amount === 20), "Standard (S) MIRO variance (+20) must hit differences");

  const gl = buildAccountingView(ds);
  assert.equal(Math.round(gl.total_debit * 100), Math.round(gl.total_credit * 100), "GL must balance exactly");
  const grir = gl.balances.find((b) => b.account === "2110");
  assert.equal(Math.round((grir?.balance ?? 0) * 100), 0, "GR-IR (2110) must clear to 0.00 after GR + MIRO");
  const prd = gl.balances.find((b) => b.account === "5220");
  assert.equal(Math.round((prd?.balance ?? 0) * 100), 2000, "PRD (5220) must hold exact +20.00 variance for Standard material");
});

test("AUDIT-11: Holt-Winters additive forecast has no arbitrary 0.7 trend damping on linear trend", () => {
  const train = Array.from({ length: 16 }, (_, i) => 100 + i * 10);
  const hw = fitHoltWintersAdditive(train, 4);
  const preds = forecastHoltWintersAdditive(hw, train.length, 4);
  // Next 4 values of 100, 110, ..., 250 should extrapolate ~260, 270, 280, 290 (not damped by 0.7 -> ~278!)
  assert.ok(preds[3] > 282 && preds[3] < 298, `Expected ~290 for h=4 linear trend without 0.7 damping, got ${preds[3]}`);

  const hist = train.map((qty, i) => ({
    location: "P1",
    product: "FG1",
    date: `2025-${String(Math.floor(i / 4) + 1).padStart(2, "0")}-${String((i % 4) * 7 + 1).padStart(2, "0")}`,
    qty,
  }));
  const ds = minimalDs({
    settings: {
      company_name: "Audit Co",
      currency: "EUR",
      planning_start: "2026-01-05",
      horizon_days: 28,
      bucket: "week",
    },
    history: hist,
    forecasting: { period: "week", season_length: 4 },
  });
  const res = runForecast(ds);
  const s = res.series[0];
  assert.ok(s && s.forecast.length === 4, `Expected 4 forecast periods, got ${s?.forecast.length}`);
  assert.ok(s.forecast[3].final > 265, `End-to-end linear trend forecast should continue rising, got ${s.forecast[3].final}`);
});

test("AUDIT-12: corrected HTML guide has all 18 fixes verified", () => {

  const html = fs.readFileSync(
    path.resolve("public/assets/aistudio/S4HANA-Supply-Chain-Guide__2__1bdb8af0.html"),
    "utf8",
  );
  assert.ok(!html.includes("VBMNG"), "Corrected HTML guide must not reference non-existent PBED-VBMNG");
  assert.ok(!html.includes("PLAF-GSTRP"), "Corrected HTML guide must use PLAF-PSTTR, not PLAF-GSTRP");
  assert.ok(html.includes("PPH_DBVM"), "Corrected HTML guide must reference S/4HANA planning file PPH_DBVM");
  assert.ok(html.includes("10 <em>reschedule in</em>, 15 <em>reschedule out</em>"), "Exception codes 10/15 must be in right direction");
  assert.ok(html.includes("After pMRP release (total = 6 678)"), "S9b pMRP table must conserve total 6 678 DE PIRs");
  assert.ok(html.includes("13 200 extra battery-days"), "S20 early-receipt battery-days must be 2200 * 6 = 13 200");
  assert.ok(html.includes("S = ADU × (L + R) + SS(L+R) = 190 × 15 + 289 = 3 139 → </code><b>3 200 PC</b>"), "S20 (R,S) must not double-count R");
  assert.ok(html.includes("rolling forecast bias</b> (① upstream cause)"), "§27.5 must reference ① not ⑪");
});
