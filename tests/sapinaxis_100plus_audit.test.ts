import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getExample, listExamples } from "../server/examples.ts";
import { DATASET_SCHEMA_DEFS } from "../server/schema_defs.ts";
import { runPlan, validateDataset } from "../server/engine/core.ts";
import {
  runForecast,
  runInventory,
  runPromise,
  runSchedule,
  runSop,
} from "../server/engine/planning.ts";
import {
  applyWhatIfChips,
  runFinance,
  runTower,
} from "../server/engine/analytics.ts";
import {
  buildVerticalsHub,
  computeBatchRecallVertical,
} from "../server/engine/verticals.ts";
import {
  exportAccountingTallyXml,
  exportEinvoiceJson,
  exportGstr1Csv,
  salesAction,
} from "../server/engine/commercial.ts";
import { createQmLot, recordQmDecision } from "../server/engine/quality.ts";
import { buildVariantsView, commitVariantOrder } from "../server/engine/variants.ts";
import { buildMsmeDataset, STARTER_FACTORY_PRODUCTS } from "../scp/web/src/lib/msmeOnboarding.ts";
import type { Dataset } from "../server/types.ts";

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

// ================================================================================================
// BLOCK A: 12 Industry Digital Twins × 8 Core Engines = 96 Live Production Scenarios
// ================================================================================================
const ALL_TWINS = listExamples();
assert.ok(ALL_TWINS.length >= 12, `Expected >= 12 industry twins, got ${ALL_TWINS.length}`);

for (const meta of ALL_TWINS) {
  const name = meta.name;

  test(`[Twin:${name}] 01. Schema & Readiness validation passes with 0 blocking errors`, () => {
    const ds = getExample(name);
    assert.ok(ds, `Missing twin ${name}`);
    const v = validateDataset(ds);
    assert.equal(
      v.blocking,
      false,
      `Twin '${name}' has blocking errors: ${JSON.stringify(v.issues.filter((i) => i.severity === "error"))}`,
    );
    assert.ok((ds.locations?.length ?? 0) > 0, `${name} must have locations`);
    assert.ok((ds.products?.length ?? 0) > 0, `${name} must have products`);
  });

  test(`[Twin:${name}] 02. MRP/DRP Supply Plan runs with valid KPIs, buckets & pegging`, () => {
    const ds = getExample(name)!;
    const plan = runPlan(ds, true);
    assert.equal(plan.ok, true, `${name} runPlan failed`);
    assert.ok(plan.buckets.length > 0, `${name} must produce buckets`);
    assert.ok(plan.nodes.length > 0, `${name} must produce plan nodes`);
    assert.ok(Number.isFinite(plan.kpis.on_time_fill_rate), `${name} fill rate must be finite`);
    assert.ok(
      plan.kpis.on_time_fill_rate >= 0 && plan.kpis.on_time_fill_rate <= 1.0001,
      `${name} fill rate out of range: ${plan.kpis.on_time_fill_rate}`,
    );
  });

  test(`[Twin:${name}] 03. Inventory & GSM Multi-Echelon MEIO obeys cost dominance`, () => {
    const ds = getExample(name)!;
    const inv = runInventory(ds);
    assert.equal(inv.ok, true, `${name} runInventory failed`);
    assert.ok(inv.nodes.length > 0, `${name} must have inventory nodes`);
    const meioCost = inv.totals?.meio_cost ?? 0;
    const singleCost = inv.totals?.single_cost ?? 0;
    assert.ok(Number.isFinite(meioCost) && Number.isFinite(singleCost));
    assert.ok(
      meioCost <= singleCost + 1e-4,
      `${name} MEIO cost (${meioCost}) exceeded single-stage cost (${singleCost})`,
    );
  });

  test(`[Twin:${name}] 04. Demand Forecast 19-model tournament completes without NaN`, () => {
    const ds = getExample(name)!;
    const fc = runForecast(ds);
    assert.equal(fc.ok, true, `${name} runForecast failed`);
    assert.ok(fc.periods.length > 0, `${name} must produce forecast periods`);
    for (const s of fc.series) {
      for (const p of s.forecast) {
        assert.ok(Number.isFinite(p.final) && p.final >= 0, `${name} invalid forecast point on ${s.key}`);
      }
    }
  });

  test(`[Twin:${name}] 05. HiGHS LP S&OP optimization solves cleanly`, () => {
    const ds = getExample(name)!;
    const sop = runSop(ds);
    assert.equal(sop.ok, true, `${name} runSop failed`);
    assert.ok(sop.buckets.length > 0, `${name} S&OP must have buckets`);
    assert.ok(sop.economics !== null, `${name} S&OP must compute economics`);
    assert.ok(Number.isFinite(sop.economics!.total_cost));
  });

  test(`[Twin:${name}] 06. ATP/CTP Promising (entry & BOP) never over-confirms demand`, () => {
    const ds = getExample(name)!;
    const entry = runPromise(ds, "entry");
    const bop = runPromise(ds, "bop");
    assert.equal(entry.ok, true, `${name} entry promise failed`);
    assert.equal(bop.ok, true, `${name} BOP promise failed`);
    for (const o of entry.orders) {
      assert.ok(o.confirmed <= o.qty + 1e-4, `${name} over-confirmed order ${o.order}`);
    }
    for (const o of bop.orders) {
      assert.ok(o.confirmed <= o.qty + 1e-4, `${name} BOP over-confirmed order ${o.order}`);
    }
  });

  test(`[Twin:${name}] 07. Finance reconciliation & 20-KPI Control Tower succeed`, () => {
    const ds = getExample(name)!;
    const fin = runFinance(ds);
    assert.equal(fin.ok, true, `${name} runFinance failed`);
    assert.equal(fin.reconciliation?.reconciled, true, `${name} finance reconciliation failed`);
    const tower = runTower(ds);
    assert.equal(tower.ok, true, `${name} runTower failed`);
    assert.equal(tower.kpis.length, 20, `${name} must emit all 20 SAP IBP Control Tower KPIs`);
  });

  test(`[Twin:${name}] 08. Industry Verticals Hub (6 lenses) computes valid diagnostics`, () => {
    const ds = getExample(name)!;
    const hub = buildVerticalsHub(ds);
    assert.equal(hub.ok, true, `${name} buildVerticalsHub failed`);
    assert.ok(hub.recommended_vertical.length > 0);
    assert.equal(hub.omnichannel.ok, true);
    assert.equal(hub.working_capital.ok, true);
    assert.equal(hub.expiry_rma.ok, true);
    assert.equal(hub.spares_mro.ok, true);
    assert.equal(hub.batch_carbon.ok, true);
    assert.equal(hub.supplier_scorecard.ok, true);
  });
}

// ================================================================================================
// BLOCK B: All 5 Safety Stock Methods & All 5 Lot-Sizing Policies = 10 Scenarios
// ================================================================================================
function withPolicyOnFirstFg(
  mutate: (lp: NonNullable<Dataset["location_products"]>[number]) => void,
): { ds: Dataset; loc: string; prod: string } {
  const ds = clone(getExample("kitchenware_network")!);
  const fgIds = new Set((ds.products ?? []).filter((p) => p.type === "FG").map((p) => p.id));
  const lp = (ds.location_products ?? []).find((x) => fgIds.has(x.product)) ?? ds.location_products![0];
  mutate(lp);
  return { ds, loc: lp.location, prod: lp.product };
}

test("[SafetyStock] 01. Method 'none' sets configured safety stock to 0", () => {
  const { ds, loc, prod } = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "none", qty: 0, days: 0, service_level: 0.95, demand_cv: 0.25, lead_time_cv: 0.1 };
  });
  const inv = runInventory(ds);
  const node = inv.nodes.find((n) => n.location === loc && n.product === prod)!;
  assert.ok(node, "Target inventory node must exist");
  assert.equal(node.current_ss, 0);
});

test("[SafetyStock] 02. Method 'fixed' honors exact configured unit buffer", () => {
  const { ds, loc, prod } = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "fixed", qty: 175, days: 0, service_level: 0.95, demand_cv: 0.25, lead_time_cv: 0.1 };
  });
  const inv = runInventory(ds);
  const node = inv.nodes.find((n) => n.location === loc && n.product === prod)!;
  assert.ok(node);
  assert.equal(node.current_ss, 175);
});

test("[SafetyStock] 03. Method 'days_of_supply' covers what is needed in the next N days", () => {
  const s7 = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "days_of_supply", qty: 0, days: 7, service_level: 0.95, demand_cv: 0.25, lead_time_cv: 0.1 };
  });
  const s14 = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "days_of_supply", qty: 0, days: 14, service_level: 0.95, demand_cv: 0.25, lead_time_cv: 0.1 };
  });
  const n7 = runInventory(s7.ds).nodes.find((n) => n.location === s7.loc && n.product === s7.prod)!;
  const n14 = runInventory(s14.ds).nodes.find((n) => n.location === s14.loc && n.product === s14.prod)!;
  assert.ok(n7.current_ss > 0, "7-day cover must produce positive safety stock");
  assert.ok(Math.abs(n14.current_ss - 2 * n7.current_ss) < 1e-6, "14 days cover twice the average need of 7");
  // the plan itself holds what the coming days need: with weekly buckets, 7 days is that week's requirement, 14 days two weeks'
  const plan = (d: Dataset) => runPlan(d).nodes.find((n) => n.location === s7.loc && n.product === s7.prod)!.buckets;
  const need = plan(s7.ds).map((b) => b.gross_dependent + b.gross_independent);
  assert.equal(plan(s7.ds)[0].safety_stock, need[0]);
  assert.equal(plan(s14.ds)[0].safety_stock, need[0] + need[1]);
});

test("[SafetyStock] 04. Method 'service_level' increases buffer strictly from 85% to 99%", () => {
  const s85 = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "service_level", qty: 0, days: 0, service_level: 0.85, demand_cv: 0.35, lead_time_cv: 0.15 };
  });
  const s99 = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "service_level", qty: 0, days: 0, service_level: 0.99, demand_cv: 0.35, lead_time_cv: 0.15 };
  });
  const n85 = runInventory(s85.ds).nodes.find((n) => n.location === s85.loc && n.product === s85.prod)!;
  const n99 = runInventory(s99.ds).nodes.find((n) => n.location === s99.loc && n.product === s99.prod)!;
  assert.ok(n99.current_ss > n85.current_ss, `99% CSL (${n99.current_ss}) must exceed 85% CSL (${n85.current_ss})`);
});

test("[SafetyStock] 05. Method 'fill_rate' (Beta / unit loss function) scales monotonically 90% -> 99.5%", () => {
  const f90 = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "fill_rate", qty: 0, days: 0, service_level: 0.9, demand_cv: 0.4, lead_time_cv: 0.15 };
  });
  const f995 = withPolicyOnFirstFg((lp) => {
    lp.safety_stock = { method: "fill_rate", qty: 0, days: 0, service_level: 0.995, demand_cv: 0.4, lead_time_cv: 0.15 };
  });
  const n90 = runInventory(f90.ds).nodes.find((n) => n.location === f90.loc && n.product === f90.prod)!;
  const n995 = runInventory(f995.ds).nodes.find((n) => n.location === f995.loc && n.product === f995.prod)!;
  assert.ok(n995.current_ss > n90.current_ss, `99.5% Fill Rate (${n995.current_ss}) must exceed 90% Fill Rate (${n90.current_ss})`);
});

for (const policy of ["L4L", "FIXED", "POQ", "EOQ", "MIN_MAX"] as const) {
  test(`[LotSizing] Policy '${policy}' runs cleanly inside MRP supply planning`, () => {
    const { ds } = withPolicyOnFirstFg((lp) => {
      lp.lot_sizing = {
        policy,
        fixed_qty: 200,
        period_days: 14,
        min_qty: 50,
        max_qty: 800,
        multiple: 10,
        order_up_to: 600,
        reorder_point: 150,
        order_cost: 500,
      };
    });
    const plan = runPlan(ds);
    assert.equal(plan.ok, true, `Lot sizing policy ${policy} failed in runPlan`);
    assert.ok(plan.orders.length > 0);
  });
}

// ================================================================================================
// BLOCK C: Schema Integrity, Edge/Stress Cases, Compliance & SEO Audit = 12 Scenarios
// ================================================================================================
test("[Schema] 01. LocationProduct schema exposes SafetyStockPolicy, LotSizing & all MRP fields", () => {
  assert.ok(DATASET_SCHEMA_DEFS.SafetyStockPolicy, "Missing SafetyStockPolicy in DATASET_SCHEMA_DEFS");
  assert.ok(DATASET_SCHEMA_DEFS.LotSizing, "Missing LotSizing in DATASET_SCHEMA_DEFS");
  const lpProps = (DATASET_SCHEMA_DEFS.LocationProduct as { properties: Record<string, unknown> }).properties;
  for (const field of [
    "safety_stock",
    "lot_sizing",
    "mrp_type",
    "mrp_controller",
    "procurement",
    "gr_processing_days",
    "safety_time_days",
    "ddmrp_buffer",
    "strategy",
    "on_hand",
  ]) {
    assert.ok(field in lpProps, `LocationProduct schema missing required editable field '${field}'`);
  }
});

test("[Stress] 02. Extreme +150% demand spike survives MRP, S&OP, PP/DS & Control Tower without NaN", () => {
  const ds = applyWhatIfChips(getExample("kitchenware_network")!, [{ kind: "demand", pct: 150 }]);
  const plan = runPlan(ds);
  const sop = runSop(ds);
  const sched = runSchedule(ds);
  const tower = runTower(ds);
  assert.equal(plan.ok, true);
  assert.equal(sop.ok, true);
  assert.equal(sched.ok, true);
  assert.equal(tower.ok, true);
  assert.ok(Number.isFinite(plan.kpis.on_time_fill_rate));
  assert.ok(tower.worklist.length > 0, "150% demand shock should surface actionable exceptions");
});

test("[Stress] 03. Zero initial stock across all locations plans recovery without errors", () => {
  const ds = clone(getExample("single_product_plant")!);
  for (const lp of ds.location_products ?? []) {
    lp.on_hand = 0;
  }
  const plan = runPlan(ds);
  assert.equal(plan.ok, true);
  assert.ok(plan.orders.length > 0, "Zero-stock network must generate replenishment orders");
});

test("[Stress] 04. Supplier lead-time doubling (+14 days) increases inventory buffer requirements", () => {
  const base = getExample("kitchenware_network")!;
  const delayed = applyWhatIfChips(base, [{ kind: "lead_time", days: 14 }]);
  const invBase = runInventory(base);
  const invDelayed = runInventory(delayed);
  assert.equal(invDelayed.ok, true);
  assert.ok(
    (invDelayed.totals?.single_cost ?? 0) >= (invBase.totals?.single_cost ?? 0),
    "Longer lead times must not reduce required single-stage safety stock cost",
  );
});

test("[Edge] 05. Missing optional horizon_days safely defaults without crashing engine", () => {
  const ds = clone(getExample("single_product_plant")!);
  delete (ds.settings as Partial<Dataset["settings"]>).horizon_days;
  const plan = runPlan(ds);
  const fc = runForecast(ds);
  assert.equal(plan.ok, true);
  assert.equal(fc.ok, true);
  assert.ok(plan.buckets.length > 0);
});

test("[Strategy] 06. Switching SKU from MTS_CONSUME to MTO excludes forecast demand from MRP", () => {
  const ds = clone(getExample("single_product_plant")!);
  const prod = ds.products![0].id;
  const basePlan = runPlan(ds);
  for (const lp of ds.location_products ?? []) {
    if (lp.product === prod) lp.strategy = "MTO";
  }
  const mtoPlan = runPlan(ds);
  assert.equal(mtoPlan.ok, true);
  assert.ok(
    mtoPlan.kpis.independent_demand <= basePlan.kpis.independent_demand,
    "MTO must not exceed MTS total independent demand",
  );
});

test("[Vertical] 07. Pharma cold-chain detects FEFO expiry/shelf-life risk and recommends expiry_rma", () => {
  const hub = buildVerticalsHub(getExample("pharma_cold_chain")!);
  assert.equal(hub.ok, true);
  assert.equal(hub.recommended_vertical, "expiry_rma");
});

test("[Vertical] 08. Specialty chemicals traces upstream suppliers, warehouse & downstream recall", () => {
  const res = computeBatchRecallVertical(getExample("specialty_chemicals")!, "BATCH-RTM-2604A");
  assert.equal(res.ok, true);
  assert.ok(res.recall.upstream_suppliers.length >= 2);
  assert.ok(res.recall.downstream_customers.length >= 1);
  assert.ok(res.carbon.modal_shift_saving_kg > 0);
});

test("[GST] 09. Intra-state billing emits CGST+SGST while inter-state billing emits IGST", () => {
  const intraDs = buildMsmeDataset({
    companyName: "Pune Tools",
    currency: "INR",
    region: "Maharashtra",
    taxId: "27AABCP1234A1Z1",
    gstRatePct: 18,
    plantName: "Pune Plant",
    customerName: "Mumbai Buyer",
    customerRegion: "Maharashtra",
    customerTaxId: "27AABCM5678B1Z2",
    planningStart: "2026-04-06",
    products: STARTER_FACTORY_PRODUCTS,
  });
  const intraInv = salesAction(intraDs as any, {
    action: "create_invoices",
    customer: "CUST-MAIN",
    date: "2026-04-08",
    lines: [{ product: "FG-MIXER-500", qty: 5, price: 2450 }],
  } as any);
  assert.equal(intraInv.dataset.invoices![0].tax_split, "cgst_sgst");

  const interDs = buildMsmeDataset({
    companyName: "Pune Tools",
    currency: "INR",
    region: "Maharashtra",
    taxId: "27AABCP1234A1Z1",
    gstRatePct: 18,
    plantName: "Pune Plant",
    customerName: "Bengaluru Buyer",
    customerRegion: "Karnataka",
    customerTaxId: "29AABCB9999C1Z9",
    planningStart: "2026-04-06",
    products: STARTER_FACTORY_PRODUCTS,
  });
  const interInv = salesAction(interDs as any, {
    action: "create_invoices",
    customer: "CUST-MAIN",
    date: "2026-04-08",
    lines: [{ product: "FG-MIXER-500", qty: 5, price: 2450 }],
  } as any);
  assert.equal(interInv.dataset.invoices![0].tax_split, "igst");
});

test("[Compliance] 10. Tally Prime XML, GSTR-1 CSV & NIC IRP v1.1 E-Invoice JSON all generate cleanly", () => {
  const ds = buildMsmeDataset({
    companyName: "Apex Precision India",
    currency: "INR",
    region: "Gujarat",
    taxId: "24AABCA1111D1Z5",
    gstRatePct: 18,
    plantName: "Rajkot Plant",
    customerName: "Ahmedabad Traders",
    customerRegion: "Gujarat",
    customerTaxId: "24AABCT2222E1Z8",
    planningStart: "2026-04-06",
    products: STARTER_FACTORY_PRODUCTS,
  });
  const invRes = salesAction(ds as any, {
    action: "create_invoices",
    customer: "CUST-MAIN",
    date: "2026-04-08",
    lines: [{ product: "FG-KETTLE-15", qty: 12, price: 1290 }],
  } as any);
  const tally = exportAccountingTallyXml(invRes.dataset as any);
  const gstr1 = exportGstr1Csv(invRes.dataset as any);
  const einv = exportEinvoiceJson(invRes.dataset as any);
  assert.ok(tally.text.includes("<ENVELOPE>") && tally.text.includes("<VOUCHER"));
  assert.ok(gstr1.text.includes("gstin,customer_name,invoice_no"));
  const parsed = JSON.parse(einv.text) as Array<{ Version: string }>;
  assert.equal(parsed[0].Version, "1.1");
});

test("[Enterprise] 11. QM Split Usage Decision + Configurable Variant Super-BOM pass 0-error validation", () => {
  const base = clone(getExample("kitchenware_network")!);
  const plant = base.locations!.find((l) => l.type === "plant")!;
  const fg = base.products!.find((p) => p.type === "FG")!;
  const lot = createQmLot(base, {
    location: plant.id,
    product: fg.id,
    qty: 50,
    origin: "production_receipt",
    order_ref: "WO-AUDIT-1",
    add_stock: true,
  });
  const dec = recordQmDecision(lot.dataset, {
    lot_id: lot.lot!.id,
    pass_qty: 40,
    rework_qty: 5,
    scrap_qty: 5,
    return_qty: 0,
    defect_code: "SURF-SCRATCH",
    inspector: "QA Lead",
  });
  assert.equal(dec.ok, true);
  assert.equal(dec.lot?.status, "closed");

  const varView = buildVariantsView(dec.dataset);
  const booked = commitVariantOrder(dec.dataset, {
    model_id: varView.models[0].id,
    selections: { grade: "hd", finish: "coat", pack: "std" },
    qty: 10,
    customer: varView.customers[0].id,
    note: "Audit variant order",
  });
  assert.equal(booked.ok, true);
  assert.equal(validateDataset(booked.dataset).blocking, false);
});

test("[Brand & SEO] 12. SAPINAXIS 67 HTML metadata, JSON-LD", () => {
  const html = fs.readFileSync(path.resolve("scp/web/index.html"), "utf-8");
  assert.ok(html.includes("SAPINAXIS 67"), "index.html must contain SAPINAXIS 67 branding");
  assert.ok(html.includes('name="description"'), "Missing meta description");
  assert.ok(html.includes('property="og:title"'), "Missing OpenGraph og:title");
  assert.ok(html.includes('name="twitter:card"'), "Missing Twitter card meta");
  assert.ok(html.includes('type="application/ld+json"'), "Missing Schema.org JSON-LD");
  assert.ok(html.includes('"SoftwareApplication"'), "JSON-LD must declare SoftwareApplication schema");
});
