import test from "node:test";
import assert from "node:assert/strict";
import { shapeErrors } from "../server/checkShape.ts";
import { validateDataset, lenient } from "../server/engine/validate.ts";
import { runRules } from "../server/engine/validate/rules.ts";
import { RULE_TABLE } from "../server/engine/validate/ruleTable.ts";
import { getExample, listExamples } from "../server/examples.ts";
import type { Dataset } from "../server/types.ts";

const START = "2027-01-04"; // Monday

function base(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    settings: { company_name: "Audit Test Co", currency: "INR", planning_start: START, horizon_days: 56, bucket: "week", default_calendar: "CAL" },
    calendars: [{ id: "CAL", workdays: [0, 1, 2, 3, 4], holidays: [] }],
    locations: [
      { id: "P1", name: "Plant 1", type: "plant" },
      { id: "DC1", name: "DC 1", type: "dc" },
      { id: "SUP1", name: "Supplier 1", type: "supplier" },
      { id: "CUST1", name: "Customer 1", type: "customer" },
    ],
    products: [
      { id: "FG", name: "Finished Good", type: "FG", price: 100, weight_kg: 1, volume_m3: 0.01 },
      { id: "RM", name: "Raw Material", type: "RM", weight_kg: 1, volume_m3: 0.01 },
    ],
    resources: [{ id: "R1", name: "Line 1", location: "P1", units: 1, hours_per_shift: 8, shifts_per_day: 1 }],
    location_products: [
      { location: "P1", product: "FG", on_hand: 0 },
      { location: "P1", product: "RM", on_hand: 0 },
    ],
    production_sources: [{
      id: "PS1", location: "P1", product: "FG", yield_rate: 1,
      components: [{ product: "RM", qty: 1 }],
      operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }],
    }],
    purchasing_sources: [{ id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5 }],
    lanes: [{ id: "L-SUP", origin: "SUP1", destination: "P1", modes: [{ mode: "truck_ftl", transit_days: 1 }] }],
    demand: [{ id: "SO-1", kind: "sales_order", location: "P1", product: "FG", date: "2027-01-18", qty: 10 }],
    ...over,
  };
}

const codes = (ds: Record<string, unknown>) => new Set(validateDataset(ds as unknown as Dataset).issues.map((i) => i.code));
const hasCode = (ds: Record<string, unknown>, code: string) => validateDataset(ds as unknown as Dataset).issues.some((i) => i.code === code);
const hasShape = (ds: Record<string, unknown>, locSub: string) =>
  shapeErrors(ds).some((e) => e.loc.join(".") === locSub || e.loc.join(".").includes(locSub));

// ---- ED-1: x-also / x-loss auto-derived contract ----
test("ED-1: ProductionSource scrap_rate and assembly_scrap reject negative, >=1, and non-finite even alongside yield_rate:1", () => {
  for (const field of ["scrap_rate", "assembly_scrap"] as const) {
    for (const bad of [-5, -0.01, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const ds = base({
        production_sources: [{ id: "PS1", location: "P1", product: "FG", yield_rate: 1, [field]: bad, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] }],
      });
      assert.ok(hasShape(ds, `production_sources.0.${field}`), `shapeErrors must reject ${field}=${bad}`);
      assert.ok(hasCode(ds, "SET_ASIDE"), `validateDataset must set aside invalid ${field}=${bad}`);
    }
    const ok = base({
      production_sources: [{ id: "PS1", location: "P1", product: "FG", yield_rate: 1, [field]: 0.1, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.1 }] }],
    });
    assert.equal(shapeErrors(ok).length, 0, `valid ${field}=0.1 must pass`);
  }
});

test("ED-1 & ED-32(b): auto-derived x-also aliases and BomComponent aliases validated even when primary field is present", () => {
  assert.ok(hasShape(base({ location_products: [{ location: "P1", product: "FG", unit_value: 0, unit_cost: -500 }] }), "location_products.0.unit_cost"));
  assert.ok(hasShape(base({ lanes: [{ id: "L1", origin: "SUP1", destination: "P1", modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_shipment: 0, fixed_cost: -1000 }] }] }), "lanes.0.modes.0.fixed_cost"));
  assert.ok(hasShape(base({ purchasing_sources: [{ id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, order_multiple: 1, rounding_qty: 0.5 }] }), "purchasing_sources.0.rounding_qty"));
  assert.ok(hasShape(base({ purchasing_sources: [{ id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, min_order_qty: 0, moq: -1 }] }), "purchasing_sources.0.moq"));
  assert.ok(hasShape(base({ purchasing_sources: [{ id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, share: 1, quota: 1.5 }] }), "purchasing_sources.0.quota"));
  assert.ok(hasShape(base({ purchasing_sources: [{ id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, fixed_vendor: false, fixed: "yes" }] }), "purchasing_sources.0.fixed"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", lead_time_days: 1, fixed_lead_time_workdays: -2 }] }), "production_sources.0.fixed_lead_time_workdays"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", unit_cost: 0, conversion_cost_per_unit: -1 }] }), "production_sources.0.conversion_cost_per_unit"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", share: 1, quota: -0.2 }] }), "production_sources.0.quota"));
  assert.ok(hasShape(base({ mrp_groups: [{ id: "G1", time_fence_days: 0, planning_time_fence_days: -3 }] }), "mrp_groups.0.planning_time_fence_days"));
  assert.ok(hasShape(base({ lanes: [{ id: "L1", origin: "SUP1", destination: "P1", share: 1, quota: 1.2, modes: [{ transit_days: 1 }] }] }), "lanes.0.quota"));
  assert.ok(hasShape(base({ products: [{ id: "FG", hsn_code: "7208", hsn: 7208 }] }), "products.0.hsn"));
  // BomComponent manual aliases checked alongside primary fields
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", components: [{ product: "RM", qty: 1, qty_per: -1 }] }] }), "production_sources.0.components.0.qty_per"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", components: [{ product: "RM", qty: 1, scrap: 0, scrap_rate: 1 }] }] }), "production_sources.0.components.0.scrap_rate"));
});

// ---- ED-32(a): malformed clock / challans / freight_orders never throw ----
test("ED-32(a): malformed planning_start, horizon_days, challans.sent_on, and freight_orders.deliveries return INVALID_VALUE without throwing", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["bad planning_start", base({ settings: { planning_start: "not-a-date", horizon_days: 56 } })],
    ["feb 30 planning_start", base({ settings: { planning_start: "2027-02-30", horizon_days: 56 } })],
    ["NaN horizon_days", base({ settings: { planning_start: START, horizon_days: Number.NaN } })],
    ["negative horizon_days", base({ settings: { planning_start: START, horizon_days: -10 } })],
    ["huge horizon_days", base({ settings: { planning_start: START, horizon_days: 1e9 } })],
    ["bad challan sent_on", base({ challans: [{ id: "CH1", job_worker: "SUP1", ship_from: "P1", order: "WO1", sent_on: "bad", lines: [{ product: "RM", qty: 10, location: "P1" }] }] })],
    ["non-array freight deliveries", base({ freight_orders: [{ id: "FO1", lane: "L-SUP", deliveries: "DEL-1" }] })],
  ];
  for (const [label, ds] of cases) {
    const res = validateDataset(ds as unknown as Dataset);
    assert.equal(res.blocking, true, `${label} must be blocking`);
    assert.ok(res.issues.some((i) => i.code === "INVALID_VALUE"), `${label} must emit INVALID_VALUE`);
    const direct = runRules(ds);
    assert.ok(direct.issues.some((i) => i.code === "INVALID_VALUE"), `direct runRules(${label}) must emit INVALID_VALUE without throwing`);
  }
});

// ---- ED-32(b), EP-13, EP-19: nested engine-read fields and bounds ----
test("ED-32(b), EP-13, EP-19: nested fields, period_days>=0, service_level<1, yield_rate>0, scrap<1", () => {
  assert.ok(hasShape(base({ demand: [{ id: "FC1", kind: "forecast", location: "P1", product: "FG", date: START, qty: 10, period_days: -1 }] }), "period_days"));
  assert.ok(hasShape(base({ demand: [{ id: "FC1", kind: "forecast", location: "P1", product: "FG", date: START, qty: 10, original_date: "bad" }] }), "original_date"));
  assert.ok(hasShape(base({ location_products: [{ location: "P1", product: "FG", safety_stock: { method: "service_level", service_level: 1.0, demand_cv: 0.2 } }] }), "service_level"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", yield_rate: 0 }] }), "yield_rate"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", components: [{ product: "RM", qty: 1, scrap: 1 }] }] }), "scrap"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", operations: [{ seq: 10, resource: "R1", scrap: 1 }] }] }), "scrap"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", operations: [{ seq: 10, subcontract: { workdays: -1 } }] }] }), "subcontract"));
  assert.ok(hasShape(base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", co_products: [{ product: "RM", qty: 0, cost_share: 1.5 }] }] }), "co_products"));
  assert.ok(hasShape(base({ location_products: [{ location: "P1", product: "FG", order_stock: [{ order: "SO-1", qty: -5 }] }] }), "order_stock"));
  assert.ok(hasShape(base({ resources: [{ id: "R1", location: "P1", capacity_changes: [{ valid_from: "bad", units: -1 }] }] }), "capacity_changes"));
  assert.equal(shapeErrors(base({ resources: [{ id: "R1", location: "P1", capacity_changes: [{ valid_from: START, valid_to: "2027-01-10", units: 0 }] }] })).length, 0, "units:0 outage must remain valid");
  assert.ok(hasShape(base({ receipts: [{ id: "WO1", kind: "production", location: "P1", product: "FG", due_date: START, qty: 10, reservations: [{ location: "P1", product: "RM", qty: -1, date: "bad" }] }] }), "reservations"));
  // bom_alternatives: self-component, duplicate component, duplicate alt id, to_qty < from_qty, scrap=1
  const altChecks = [
    [{ id: "A1", components: [{ product: "FG", qty: 1 }] }],
    [{ id: "A1", components: [{ product: "RM", qty: 1 }, { product: "RM", qty: 2 }] }],
    [{ id: "A1", components: [{ product: "RM", qty: 1 }] }, { id: "A1", components: [{ product: "RM", qty: 2 }] }],
    [{ id: "A1", from_qty: 10, to_qty: 5, components: [{ product: "RM", qty: 1 }] }],
    [{ id: "A1", components: [{ product: "RM", qty: 1, scrap: 1 }] }],
  ];
  for (const bom_alternatives of altChecks) {
    const ds = base({ production_sources: [{ id: "PS1", location: "P1", product: "FG", bom_alternatives, operations: [{ seq: 10, resource: "R1" }] }] });
    assert.ok(hasCode(ds, "SET_ASIDE"), `invalid bom_alternatives must be set aside: ${JSON.stringify(bom_alternatives)}`);
  }
});

// ---- ED-32(c): 16 previously-def:"" collections ----
test("ED-32(c): all 16 previously-unchecked collections enforce numeric/date/enum/array checks", () => {
  const badEntries: [string, Record<string, unknown>][] = [
    ["cancelled_purchase_orders", { id: "PO1", order_date: "bad" }],
    ["purchase_valuation", { id: "PV1", base: -1 }],
    ["stock_targets", { location: "P1", product: "FG", date: "bad", qty: -1 }],
    ["inventory_docs", { id: "ID1", date: "bad", book_basis: "bogus" }],
    ["warehouse_tasks", { id: "WT1", kind: "teleport", qty: -5 }],
    ["waves", { id: "W1", created_on: "bad", deliveries: "not-arr" }],
    ["freight_orders", { id: "FO1", weight_kg: -1, deliveries: "not-arr" }],
    ["carrier_bank_accounts", { id: "BA1", starts_on: "bad", opening_minor: 1.5 }],
    ["carrier_bank_lines", { id: "BL1", date: "bad", amount_minor: 1.2 }],
    ["carrier_bank_periods", { id: "BP1", starts_on: "bad", line_count: -1 }],
    ["supplier_payment_instructions", { id: "SP1", execute_on: "bad", legs: [{ invoice: "I1", amount_minor: -10 }] }],
    ["third_party_orders", { id: "TP1", qty: -1, shipments: [{ date: "bad", qty: -2 }] }],
    ["challans", { id: "CH1", sent_on: "bad", charge: -5 }],
    ["shipping_notices", { id: "SN1", shipped_on: "bad", source: "fax" }],
    ["intercompany_invoices", { id: "IC1", kind: "bogus", date: "bad" }],
    ["production_cost_postings", { id: "PC1", date: "bad", kind: "other", amount_minor: 1.5 }],
  ];
  for (const [coll, row] of badEntries) {
    assert.ok(shapeErrors({ [coll]: [row] }).length > 0, `collection ${coll} must reject malformed record`);
  }
  // Legacy third_party_orders shape (order_date / wanted) stays valid
  assert.equal(shapeErrors({
    third_party_orders: [{ id: "TP-1", supplier: "SUP1", customer: "CUST1", product: "FG", qty: 5, price: 100, cost: 60, order_date: START, wanted: START }],
  }).length, 0);
});

// ---- ED-32(d): OPTIONAL_REFS ----
test("ED-32(d): empty optional refs (withdraw_from, like_location, contract.location, allocation.family) do not set_aside or REF_UNKNOWN", () => {
  const ds = base({
    history: [{ location: "P1", product: "FG", date: "2026-12-01", qty: 10 }],
    location_products: [
      { location: "P1", product: "FG", on_hand: 0, withdraw_from: "" },
      { location: "P1", product: "RM", on_hand: 0 },
    ],
    npi: [{ location: "P1", product: "RM", like_product: "FG", like_location: "", launch_date: START }],
    contracts: [{ id: "K1", supplier: "SUP1", location: "", valid_from: START, valid_to: "2027-06-01", lines: [{ product: "RM", price: 10 }] }],
    allocations: [{ id: "AL1", product: "FG", family: "", start: START, end: "2027-02-01", qty: 100 }],
  });
  const v = validateDataset(ds as unknown as Dataset);
  assert.equal(v.set_aside.length, 0, `unexpected set_aside: ${JSON.stringify(v.set_aside)}`);
  assert.equal(v.issues.some((i) => i.code === "REF_UNKNOWN"), false, `unexpected REF_UNKNOWN: ${JSON.stringify(v.issues)}`);
});

// ---- ED-32(e): depth-25 phantom diamond DAG completes fast ----
test("ED-32(e): depth-25 phantom diamond DAG completes in under 500ms without exponential blowup", () => {
  const depth = 25;
  const products: Record<string, unknown>[] = [{ id: "FG", type: "FG", price: 100 }, { id: "LEAF", type: "RM" }];
  const lps: Record<string, unknown>[] = [{ location: "P1", product: "FG", on_hand: 0 }, { location: "P1", product: "LEAF", on_hand: 100 }];
  const pss: Record<string, unknown>[] = [];
  for (let i = 1; i <= depth; i++) {
    for (const s of ["A", "B"]) {
      const id = `PH-${i}-${s}`;
      products.push({ id, type: "SFG" });
      lps.push({ location: "P1", product: id, phantom: true });
      const comps = i === depth ? [{ product: "LEAF", qty: 1 }] : [{ product: `PH-${i + 1}-A`, qty: 1 }, { product: `PH-${i + 1}-B`, qty: 1 }];
      pss.push({ id: `PS-${id}`, location: "P1", product: id, components: comps, operations: [{ seq: 10, resource: "R1" }] });
    }
  }
  pss.push({ id: "PS-FG", location: "P1", product: "FG", components: [{ product: "PH-1-A", qty: 1 }, { product: "PH-1-B", qty: 1 }], operations: [{ seq: 10, resource: "R1" }] });
  const ds = base({
    products,
    location_products: lps,
    production_sources: pss,
    purchasing_sources: [{ id: "PU-LEAF", supplier: "SUP1", location: "P1", product: "LEAF", price: 1, lead_time_days: 5 }],
  });
  const t0 = performance.now();
  const v = validateDataset(ds as unknown as Dataset);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 500, `depth-25 phantom diamond took ${elapsed.toFixed(1)} ms`);
  assert.equal(v.blocking, false);
});

// ---- ED-32(g): dead rules fixed ----
test("ED-32(g): COLD_CHAIN_LANE reads storage_condition and WH_MISFIT checks movement from_bin/to_bin", () => {
  const cold = base({
    products: [{ id: "FG", type: "FG", storage_condition: "chilled", price: 100 }, { id: "RM", type: "RM" }],
    lanes: [{ id: "L-COLD", origin: "P1", destination: "DC1", products: ["FG"], modes: [{ mode: "truck_ftl", transit_days: 1 }] }],
  });
  assert.ok(hasCode(cold, "COLD_CHAIN_LANE"));
  const reefer = base({
    products: [{ id: "FG", type: "FG", storage_condition: "frozen", price: 100 }, { id: "RM", type: "RM" }],
    lanes: [{ id: "L-COLD", origin: "P1", destination: "DC1", products: ["FG"], modes: [{ mode: "reefer", transit_days: 1 }] }],
  });
  assert.equal(hasCode(reefer, "COLD_CHAIN_LANE"), false);

  const badFrom = base({
    storage_types: [{ location: "P1", id: "BULK" }],
    bins: [{ location: "P1", id: "B1", storage_type: "BULK" }],
    movements: [{ id: "M1", date: START, type: "receipt", location: "P1", product: "FG", qty: 5, from_bin: "GHOST" }],
  });
  const badTo = base({
    storage_types: [{ location: "P1", id: "BULK" }],
    bins: [{ location: "P1", id: "B1", storage_type: "BULK" }],
    movements: [{ id: "M1", date: START, type: "receipt", location: "P1", product: "FG", qty: 5, to_bin: "GHOST2" }],
  });
  assert.ok(validateDataset(badFrom as unknown as Dataset).issues.some((i) => i.code === "WH_MISFIT" && i.object_type === "movement" && i.field === "from_bin"));
  assert.ok(validateDataset(badTo as unknown as Dataset).issues.some((i) => i.code === "WH_MISFIT" && i.object_type === "movement" && i.field === "to_bin"));
});

// ---- ED-48: §2B verification & fixes ----
test("ED-48: composite '/' keys, 17 added duplicates(), LANE_WEIGHT_MISSING, FX_MISSING, unused calendar, SS_NO_VARIABILITY, QUOTA_SUM, SERIALS_COUNT, JOBWORK_DUE, cross-field, GSTIN, checklist", () => {
  // Composite '/' keys do not split/corrupt IDs
  const slashDs = base({
    locations: [{ id: "P/1", type: "plant" }, { id: "C/1", type: "customer" }],
    products: [{ id: "FG/1", type: "FG", price: 100 }, { id: "VAR/1", type: "FG", planning_material: "FG/1" }],
    resources: [{ id: "R1", location: "P/1" }],
    location_products: [{ location: "P/1", product: "FG/1", strategy: "MTO" }],
    production_sources: [{ id: "PS1", location: "P/1", product: "FG/1", operations: [{ seq: 10, resource: "R1" }] }],
    lanes: [{ id: "L1", origin: "P/1", destination: "C/1", modes: [{ transit_days: 1 }] }],
    demand: [
      { id: "FC1", kind: "forecast", location: "P/1", product: "FG/1", date: START, qty: 10 },
      { id: "FC2", kind: "forecast", location: "C/1", product: "FG/1", date: START, qty: 10 },
      { id: "FC3", kind: "forecast", location: "P/1", product: "VAR/1", date: START, qty: 5 },
    ],
    npi: [
      { location: "P/1", product: "FG/1", like_product: "VAR/1", launch_date: START },
      { location: "P/1", product: "FG/1", like_product: "VAR/1", launch_date: START },
    ],
  });
  const sv = validateDataset(slashDs as unknown as Dataset);
  assert.ok(sv.issues.some((i) => i.code === "FORECAST_TWICE" && i.object_id === "P/1/FG/1"));
  assert.ok(sv.issues.some((i) => i.code === "VARIANT_FORECAST" && i.object_id === "P/1/VAR/1"));
  assert.ok(sv.issues.some((i) => i.code === "NPI_DUPLICATE" && i.object_id === "P/1/FG/1"));

  // duplicates(): all 17 added collections
  const dupDs = base({
    sales_orders: [{ id: "SOH1", customer: "CUST1", order_date: START }, { id: "SOH1", customer: "CUST1", order_date: START }],
    quotations: [{ id: "Q1", customer: "CUST1", valid_to: START }, { id: "Q1", customer: "CUST1", valid_to: START }],
    deliveries: [{ id: "D1", customer: "CUST1", ship_from: "P1" }, { id: "D1", customer: "CUST1", ship_from: "P1" }],
    invoices: [{ id: "I1", customer: "CUST1", date: START, due_date: START }, { id: "I1", customer: "CUST1", date: START, due_date: START }],
    returns: [{ id: "RT1", customer: "CUST1", product: "FG", qty: 1 }, { id: "RT1", customer: "CUST1", product: "FG", qty: 1 }],
    contracts: [{ id: "K1", supplier: "SUP1", valid_from: START, valid_to: START }, { id: "K1", supplier: "SUP1", valid_from: START, valid_to: START }],
    supplier_invoices: [{ id: "SI1", supplier: "SUP1", date: START, due_date: START }, { id: "SI1", supplier: "SUP1", date: START, due_date: START }],
    supplier_returns: [{ id: "SR1", supplier: "SUP1", order: "", product: "RM", location: "P1", qty: 1, date: START }, { id: "SR1", supplier: "SUP1", order: "", product: "RM", location: "P1", qty: 1, date: START }],
    customers: [{ customer: "CUST1" }, { customer: "CUST1" }],
    payment_terms: [{ id: "NET30" }, { id: "NET30" }],
    allocations: [{ id: "AL1", product: "FG", start: START, end: START, qty: 10 }, { id: "AL1", product: "FG", start: START, end: START, qty: 10 }],
    substitutions: [{ product: "FG", substitute: "RM" }, { product: "FG", substitute: "RM" }],
    variant_options: [{ product: "FG", group: "G", code: "C", name: "N" }, { product: "FG", group: "G", code: "C", name: "N" }],
    events: [{ id: "EV1", start: START, end: START }, { id: "EV1", start: START, end: START }],
    overrides: [{ location: "P1", product: "FG", date: START }, { location: "P1", product: "FG", date: START }],
    closed_orders: [{ kind: "sales", id: "CL1", product: "FG", due_date: START, ordered_qty: 1, delivered_qty: 1 }, { kind: "sales", id: "CL1", product: "FG", due_date: START, ordered_qty: 1, delivered_qty: 1 }],
    demand: [
      { id: "FC-DUP", kind: "forecast", location: "P1", product: "FG", date: START, qty: 5 },
      { id: "FC-DUP", kind: "forecast", location: "P1", product: "FG", date: "2027-01-11", qty: 5 },
    ],
  });
  const dupTypes = new Set(validateDataset(dupDs as unknown as Dataset).issues.filter((i) => i.code === "DUP_ID").map((i) => i.object_type));
  for (const t of ["sales_order", "quotation", "delivery", "invoice", "return", "contract", "supplier_invoice", "supplier_return",
    "customer", "payment_terms", "allocation", "substitution", "variant_option", "event", "override", "closed_order", "demand"]) {
    assert.ok(dupTypes.has(t), `DUP_ID missing for ${t}`);
  }

  // LANE_WEIGHT_MISSING: no false positive for DC-bought product on empty products[] lane
  const laneFp = base({
    products: [{ id: "FG", type: "FG", weight_kg: 1 }, { id: "RM", type: "RM", weight_kg: 1 }, { id: "DCBUY", type: "PKG" }],
    location_products: [{ location: "P1", product: "FG" }, { location: "P1", product: "RM" }, { location: "DC1", product: "DCBUY", on_hand: 0 }],
    purchasing_sources: [
      { id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5 },
      { id: "PU2", supplier: "SUP1", location: "DC1", product: "DCBUY", price: 1, lead_time_days: 2 },
    ],
    lanes: [{ id: "L-TR", origin: "P1", destination: "DC1", products: [], modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_kg: 5 }] }],
  });
  assert.equal(hasCode(laneFp, "LANE_WEIGHT_MISSING"), false);

  // FX_MISSING: case-insensitive, ignores disabled/expired, catches vendors & contracts
  const fxCaseOk = base({
    settings: { company_name: "Co", currency: "inr", planning_start: START, horizon_days: 56, fx_rates: { usd: 83 } },
    purchasing_sources: [
      { id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, currency: "USD" },
      { id: "PU2", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, currency: "INR" },
      { id: "PU3", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, currency: "EUR", blocked: true },
      { id: "PU4", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, currency: "GBP", valid_to: "2026-12-31" },
    ],
  });
  assert.equal(hasCode(fxCaseOk, "FX_MISSING"), false);
  const fxVendorContract = base({
    vendors: [{ supplier: "SUP1", currency: "JPY" }],
    contracts: [{ id: "K1", supplier: "SUP1", valid_from: START, valid_to: "2027-06-01", currency: "CHF", lines: [] }],
  });
  const fxHits = validateDataset(fxVendorContract as unknown as Dataset).issues.filter((i) => i.code === "FX_MISSING").map((i) => i.object_type);
  assert.ok(fxHits.includes("vendor") && fxHits.includes("contract"));

  // Unused empty calendar ignored
  const unusedCal = base({ calendars: [{ id: "CAL", workdays: [0, 1, 2, 3, 4], holidays: [] }, { id: "UNUSED", workdays: [], holidays: [] }] });
  assert.equal(hasCode(unusedCal, "CALENDAR_NO_WORKDAY_IN_HORIZON"), false);

  // SS_NO_VARIABILITY skips mrp_type:"none" and "ddmrp"
  const ssSkip = base({
    location_products: [
      { location: "P1", product: "FG", mrp_type: "none", safety_stock: { method: "service_level", service_level: 0.95 } },
      { location: "P1", product: "RM", mrp_type: "ddmrp", safety_stock: { method: "service_level", service_level: 0.95 } },
    ],
  });
  assert.equal(hasCode(ssSkip, "SS_NO_VARIABILITY"), false);

  // QUOTA_SUM includes share===1 mixed with a split, and make/transfer shares; ignores two default share:1 backups
  const quotaDefault = base({
    purchasing_sources: [
      { id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, priority: 1, share: 1 },
      { id: "PU2", supplier: "SUP1", location: "P1", product: "RM", price: 12, lead_time_days: 5, priority: 2, share: 1 },
    ],
  });
  assert.equal(hasCode(quotaDefault, "QUOTA_SUM"), false);
  const quotaMixed = base({
    purchasing_sources: [
      { id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, share: 1 },
      { id: "PU2", supplier: "SUP1", location: "P1", product: "RM", price: 12, lead_time_days: 5, share: 0.5 },
    ],
  });
  assert.ok(hasCode(quotaMixed, "QUOTA_SUM"));
  const quotaMake = base({
    production_sources: [
      { id: "PS1", location: "P1", product: "FG", share: 0.6, operations: [{ seq: 10, resource: "R1" }] },
      { id: "PS2", location: "P1", product: "FG", share: 0.6, operations: [{ seq: 10, resource: "R1" }] },
    ],
  });
  assert.ok(hasCode(quotaMake, "QUOTA_SUM"));

  // SERIALS_COUNT detects duplicate serials
  const dupSerials = base({
    products: [{ id: "FG", type: "FG", price: 100, serial_numbers: true }, { id: "RM", type: "RM" }],
    movements: [{ id: "M1", date: START, type: "receipt", location: "P1", product: "FG", qty: 2, serials: ["SN-1", "SN-1"] }],
  });
  assert.ok(validateDataset(dupSerials as unknown as Dataset).issues.some((i) => i.code === "SERIALS_COUNT" && /duplicate/i.test(i.message)));

  // JOBWORK_DUE does not double-count returns across duplicate-product lines
  const jwDup = base({
    settings: { planning_start: "2028-02-01", horizon_days: 56 },
    receipts: [{ id: "WO1", kind: "production", location: "P1", product: "FG", due_date: "2028-02-10", qty: 100 }],
    challans: [{
      id: "CH1", job_worker: "SUP1", ship_from: "P1", order: "WO1", sent_on: "2027-01-01",
      lines: [{ product: "RM", qty: 100, location: "P1" }, { product: "RM", qty: 100, location: "P1" }],
      returns: [{ date: "2027-01-10", kind: "processed", product: "FG", qty: 50, used: { RM: 100 } }],
    }],
  });
  assert.ok(hasCode(jwDup, "JOBWORK_DUE"));

  // Cross-field checks, SA_NO_PRODUCT "", PO_LINE_MISMATCH supplier ID, budgets ruleId, lot_sizing <= 0
  const cross = base({
    locations: [{ id: "P1", type: "plant" }, { id: "SUP1", type: "supplier" }, { id: "SUP2", type: "supplier" }, { id: "CUST1", type: "customer" }],
    forecasting: { abc_a: 0.9, abc_b: 0.8, xyz_x: 1.2, xyz_y: 1.0 },
    batches: [{ product: "FG", id: "B1", made_on: "2027-02-01", expires_on: "2027-01-01" }],
    invoices: [{ id: "INV1", customer: "CUST1", date: "2027-02-01", due_date: "2027-01-01" }],
    purchase_orders: [
      { id: "SA1", kind: "scheduling_agreement", supplier: "SUP1", location: "P1", order_date: START, product: "" },
      { id: "PO1", supplier: "SUP1", location: "P1", order_date: START },
    ],
    receipts: [{ id: "R1", kind: "purchase", po: "PO1", source: "SUP2", location: "P1", product: "RM", due_date: START, qty: 10 }],
    location_products: [{ location: "P1", product: "FG", lot_sizing: { policy: "FIXED", fixed_qty: 0, max_qty: 0, rounding_qty: 0 } }],
    budgets: [{ month: "2027-01", product: "", family: "" }],
  });
  const cv = validateDataset(cross as unknown as Dataset);
  assert.ok(cv.issues.some((i) => i.code === "INVALID_VALUE" && i.field === "abc_a"));
  assert.ok(cv.issues.some((i) => i.code === "INVALID_VALUE" && i.field === "xyz_x"));
  assert.ok(cv.issues.some((i) => i.code === "INVALID_VALUE" && i.object_type === "batch"));
  assert.ok(cv.issues.some((i) => i.code === "INVALID_VALUE" && i.object_type === "invoice"));
  assert.ok(cv.issues.some((i) => i.code === "SA_NO_PRODUCT" && i.object_id === "SA1"));
  assert.ok(cv.issues.some((i) => i.code === "PO_LINE_MISMATCH" && i.object_id === "R1"));
  assert.ok(cv.set_aside.some((a) => a.rule && a.field === "lot_sizing.fixed_qty"));
  assert.ok(cv.set_aside.some((a) => a.rule && a.field === "lot_sizing.max_qty"));
  assert.ok(cv.set_aside.some((a) => a.rule && a.field === "lot_sizing.rounding_qty"));
  // Budget cascade drops budget whose empty product triggers REF_UNKNOWN missing:"" (via ruleId matching)
  assert.ok(lenient(base({ budgets: [{ month: "2027-01", product: "" }] })).set_aside.some((a) => a.collection === "budgets") || !hasCode(base({ budgets: [{ month: "2027-01", product: "" }] }), "REF_UNKNOWN"));

  // GSTIN mod-36 warning (non-blocking), clean on valid check digit & non-GSTIN VAT
  const badGst = base({ settings: { planning_start: START, horizon_days: 56, company_tax_id: "27AAJCK4821M1Z3" } });
  const bgv = validateDataset(badGst as unknown as Dataset);
  assert.equal(bgv.blocking, false);
  assert.ok(bgv.issues.some((i) => i.code === "GSTIN_CHECKSUM" && i.severity === "warning"));
  const vatOk = base({ settings: { planning_start: START, horizon_days: 56, company_tax_id: "DE123456789" } });
  assert.equal(hasCode(vatOk, "GSTIN_CHECKSUM"), false);

  // checklist.ts honesty
  const chDs = base({
    products: [{ id: "FG", type: "FG" }, { id: "FG2", type: "FG" }, { id: "RM", type: "RM" }],
    demand: [{ id: "SO-1", kind: "sales_order", location: "P1", product: "FG", date: "2027-01-18", qty: 10, price: 50 }],
    history: [{ location: "P1", product: "FG2", date: "2027-01-10", qty: 0 }],
    production_sources: [{ id: "PS1", location: "P1", product: "FG", valid_to: "2026-12-31", operations: [{ seq: 10, resource: "R1" }] }],
    purchasing_sources: [],
  });
  const setup = validateDataset(chDs as unknown as Dataset).setup;
  assert.ok(setup.some((s) => s.step === "demand" && s.status === "check" && s.text.includes("FG2")), "zero/future history must not satisfy demand");
  assert.ok(setup.some((s) => s.step === "supply" && s.status === "todo"), "expired-only supply source must not satisfy supply");
  assert.equal(setup.some((s) => s.step === "prices"), false, "FG priced on all positive demand rows must not be flagged unpriced");
});

// ---- Anti-regression: live trigger test for EVERY RULE_TABLE entry ----
test("RULE_TABLE anti-regression: every rule code is actively reachable", () => {
  const triggered = new Set<string>();
  const run = (ds: Record<string, unknown>) => {
    for (const i of validateDataset(ds as unknown as Dataset).issues) triggered.add(i.code);
  };

  // One big scenario triggering the bulk of rules
  run(base({
    settings: { company_name: "Mega", currency: "INR", planning_start: "bad-date", horizon_days: 56 },
  }));
  run(base({
    settings: { company_name: "Mega", currency: "INR", planning_start: START, horizon_days: 56, default_calendar: "CAL-EMPTY", company_tax_id: "27AAJCK4821M1Z3" },
    calendars: [{ id: "CAL-EMPTY", workdays: [], holidays: [] }, { id: "CAL-EMPTY", workdays: [], holidays: [] }],
    locations: [
      { id: "P1", type: "plant", entity: "E1" }, { id: "P2", type: "plant", entity: "E2" },
      { id: "DC1", type: "dc" }, { id: "SUP1", type: "supplier", entity: "E1" },
      { id: "SUP2", type: "supplier" }, { id: "CUST1", type: "customer" },
    ],
    entities: [{ id: "E1", name: "Co 1" }, { id: "E2", name: "Co 2" }],
    transfer_prices: [{ id: "TP1", seller: "E1", buyer: "E1", method: "fixed", price: 10 }],
    products: [
      { id: "FG", type: "FG", price: 100, shelf_life_days: 2, storage_condition: "chilled", serial_numbers: true },
      { id: "VAR1", type: "FG", planning_material: "FG" },
      { id: "VAR2", type: "FG", planning_material: "VAR1" },
      { id: "RM", type: "RM" },
      { id: "PH", type: "SFG" },
      { id: "CYC1", type: "SFG" }, { id: "CYC2", type: "SFG" },
      { id: "NOSRC", type: "FG" },
    ],
    resources: [
      { id: "R1", location: "P1" },
      { id: "R2", location: "P2" },
      { id: "R-UNUSED", location: "P1" },
    ],
    location_products: [
      { location: "P1", product: "FG", on_hand: 5, safety_stock: { method: "service_level", service_level: 0.95 }, safety_time_days: 2, order_stock: [{ order: "NO-SO", qty: 3 }] },
      { location: "P1", product: "FG", on_hand: 5 }, // DUP_LOCATION_PRODUCT
      { location: "P1", product: "NOSRC", on_hand: 0, mrp_type: "ddmrp", strategy: "MTO" },
      { location: "P1", product: "RM", on_hand: 0, mrp_type: "ddmrp", safety_stock: { method: "fixed", qty: 5 } },
      { location: "P1", product: "PH", phantom: true },
      { location: "CUST1", product: "FG", on_hand: 5 },
      { location: "P1", product: "CYC1" }, { location: "P1", product: "CYC2" },
      { location: "P1", product: "VAR1", strategy: "MTO" },
    ],
    production_sources: [
      { id: "PS1", location: "P1", product: "FG", valid_from: "2027-02-01", operations: [] }, // PRODUCTION_NO_OPERATIONS, PRODUCTION_NO_LEAD_TIME, SOURCE_NOT_VALID_IN_HORIZON
      { id: "PS2", location: "P1", product: "VAR1", operations: [{ seq: 10, resource: "R2" }] }, // RESOURCE_WRONG_LOCATION
      { id: "PS-C1", location: "P1", product: "CYC1", components: [{ product: "CYC2", qty: 1 }], operations: [{ seq: 10, resource: "R1" }] },
      { id: "PS-C2", location: "P1", product: "CYC2", components: [{ product: "CYC1", qty: 1 }], operations: [{ seq: 10, resource: "R1" }] },
      { id: "PS-BAD", location: "P1", product: "FG", yield_rate: 1, scrap_rate: 1.5, operations: [{ seq: 10, resource: "R1" }] }, // SET_ASIDE
    ],
    purchasing_sources: [
      { id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 0, currency: "USD", share: 0.5, fixed: true },
      { id: "PU2", supplier: "SUP1", location: "P1", product: "RM", price: 12, lead_time_days: 10, share: 0.2, fixed: true },
      { id: "PU3", supplier: "SUP1", location: "P1", product: "FG", price: 10, lead_time_days: 10 },
    ],
    vendors: [{ supplier: "SUP1", blocked: true, payment_terms: "Net 45" }],
    customer_prices: [{ customer: "CUST1", product: "FG", price: 100, currency: "USD" }],
    lanes: [
      { id: "L-SUP", origin: "SUP1", destination: "P1", products: ["FG"], modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_kg: 5 }] },
      { id: "L-CUST", origin: "P1", destination: "CUST1", modes: [{ mode: "truck_ftl", transit_days: 1 }] },
    ],
    sales_orders: [{ id: "SO-H1", customer: "CUST1", order_date: START }],
    purchase_orders: [
      { id: "PO-1", supplier: "SUP1", location: "P1", order_date: START },
      { id: "SA-1", kind: "scheduling_agreement", supplier: "SUP1", location: "P1", order_date: START, product: "" },
    ],
    receipts: [
      { id: "REC-PO", kind: "purchase", po: "PO-1", source: "SUP2", location: "P1", product: "RM", due_date: START, qty: 10 },
      { id: "REC-TR", kind: "transfer", source: "P2", location: "P1", product: "FG", due_date: START, qty: 5 },
      { id: "RWK-1", kind: "production", location: "P1", product: "FG", due_date: START, qty: 2 },
    ],
    demand: [
      { id: "SO-MISMATCH", kind: "sales_order", order: "SO-H1", location: "P1", product: "FG", date: "2026-12-20", qty: 10 },
      { id: "SO-OUT", kind: "sales_order", location: "P1", product: "NOSRC", date: "2027-06-01", qty: 10 },
      { id: "FC1", kind: "forecast", location: "P1", product: "FG", date: "2027-01-04", qty: 10 },
      { id: "FC2", kind: "forecast", location: "P1", product: "FG", date: "2027-02-22", qty: 10 },
      { id: "FC3", kind: "forecast", location: "CUST1", product: "FG", date: "2027-01-11", qty: 5 },
      { id: "FC4", kind: "forecast", location: "P1", product: "VAR1", date: "2027-01-11", qty: 5 },
      { id: "FC5", kind: "forecast", location: "P1", product: "UNKNOWN-P", date: "2027-01-11", qty: 5 },
    ],
    confirmations: [{ order: "GONE", ship_from: "P1", ship_date: START, date: START, qty: 1 }],
    history: [{ location: "P1", product: "FG", date: "2027-01-10", qty: 5 }],
    npi: [
      { location: "P1", product: "RM", like_product: "NOSRC", launch_date: START },
      { location: "P1", product: "RM", like_product: "NOSRC", launch_date: START },
    ],
    overrides: [
      { location: "P1", product: "NOSRC", date: START },
      { location: "P1", product: "FG", date: "2027-06-01" },
    ],
    family_overrides: [{ family: "NO-FAM", date: START }],
    batches: [{ product: "FG", id: "B-EXP", made_on: "2025-01-01", expires_on: "2026-01-01" }],
    movements: [
      { id: "M1", date: "2026-12-01", type: "receipt", location: "P1", product: "FG", qty: 10, batch: "B-EXP", serials: ["S1"] },
      { id: "M2", date: "2026-12-02", type: "issue", location: "P1", product: "FG", qty: 20, batch: "NO-BATCH", reversal_of: "NO-MOV", reference: "NO-REF", from_bin: "NO-BIN" },
    ],
    freight_orders: [{ id: "FO1", lane: "NO-LANE" }],
    challans: [{ id: "CH1", job_worker: "SUP1", ship_from: "P1", order: "NO-WO", sent_on: "2020-01-01", lines: [{ product: "RM", qty: 10, location: "P1" }] }],
    storage_types: [{ location: "CUST1", id: "ST1" }],
    bins: [{ location: "P1", id: "B1", storage_type: "NO-ST" }],
  }));

  // FX_MISSING needs an unblocked purchasing source (SUP1 was blocked above)
  run(base({
    purchasing_sources: [{ id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, currency: "USD" }],
  }));
  // SHELF_LIFE_VS_LEAD_TIME & QUOTA_SUM need unblocked sources
  run(base({
    products: [{ id: "FG", type: "FG", shelf_life_days: 2, price: 100 }, { id: "RM", type: "RM" }],
    purchasing_sources: [
      { id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 10, share: 0.4 },
      { id: "PU2", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 10, share: 0.4 },
    ],
    production_sources: [{ id: "PS1", location: "P1", product: "FG", fixed_lead_time_workdays: 10, operations: [{ seq: 10, resource: "R1" }] }],
  }));
  // LOCATION_PRODUCT_DEFAULTED on DC1
  run(base({
    demand: [{ id: "SO-1", kind: "sales_order", location: "DC1", product: "FG", date: "2027-01-18", qty: 10 }],
  }));
  // STOCK_NOT_SYNCED (needs opening balance vs on_hand), STOCK_EXPIRED (unconsumed expired batch), FIXED_SOURCE_TWICE (unblocked supplier)
  run(base({
    location_products: [{ location: "P1", product: "FG", on_hand: 99 }, { location: "P1", product: "RM", on_hand: 0 }],
    purchasing_sources: [
      { id: "PU1", supplier: "SUP1", location: "P1", product: "RM", price: 10, lead_time_days: 5, fixed: true },
      { id: "PU2", supplier: "SUP1", location: "P1", product: "RM", price: 12, lead_time_days: 5, fixed: true },
    ],
    batches: [{ product: "FG", id: "B-EXP", made_on: "2025-01-01", expires_on: "2026-01-01" }],
    movements: [
      { id: "M-OPEN", date: "2026-12-01", type: "opening", location: "P1", product: "FG", qty: 10, batch: "B-EXP" },
    ],
  }));

  const missing = Object.keys(RULE_TABLE).filter((c) => !triggered.has(c));
  assert.deepEqual(missing, [], `RULE_TABLE entries not triggered: ${missing.join(", ")}`);
});

// ---- Smoke check all 12 examples never block ----
test("All 12 listExamples() validate with blocking: false", () => {
  for (const ex of listExamples()) {
    const ds = getExample(ex.name)!;
    const v = validateDataset(ds);
    assert.equal(v.blocking, false, `${ex.name} blocked: ${JSON.stringify(v.issues.filter((i) => i.severity === "error"))}`);
  }
});
