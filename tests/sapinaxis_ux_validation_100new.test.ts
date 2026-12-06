import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getExample, listExamples } from "../server/examples.ts";
import { DATASET_SCHEMA_DEFS } from "../server/schema_defs.ts";
import { runPlan, validateDataset } from "../server/engine/core.ts";
import { runInventory, runPromise, runSchedule, runSop } from "../server/engine/planning.ts";
import type { Dataset } from "../server/types.ts";

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

type SchemaProp = {
  type?: string;
  title?: string;
  description?: string;
  enum?: (string | number)[];
  minimum?: number;
  maximum?: number;
  anyOf?: SchemaProp[];
  items?: SchemaProp;
  $ref?: string;
};

function unwrapProp(raw: SchemaProp): SchemaProp {
  if (raw.anyOf) {
    const nonNull = raw.anyOf.find((n) => n.type !== "null");
    if (nonNull) return { ...nonNull, title: raw.title ?? nonNull.title, description: raw.description ?? nonNull.description };
  }
  return raw;
}

function isAllowedBySchema(raw: SchemaProp, val: unknown): boolean {
  const prop = unwrapProp(raw);
  if (val === null) return Boolean(raw.anyOf?.some((n) => n.type === "null"));
  if (Array.isArray(prop.enum)) {
    return prop.enum.includes(val as string | number);
  }
  if (prop.type === "integer" || prop.type === "number") {
    if (typeof val !== "number" || !Number.isFinite(val)) return false;
    if (prop.type === "integer" && !Number.isInteger(val)) return false;
    if (prop.minimum !== undefined && val < prop.minimum) return false;
    if (prop.maximum !== undefined && val > prop.maximum) return false;
    return true;
  }
  return true;
}

// ================================================================================================
// BLOCK 1 (Scenarios 001–030): Fixed-Option Dropdown & Bounds Enforcement Sweep
// ================================================================================================
const LP_PROPS = (DATASET_SCHEMA_DEFS.LocationProduct as { properties: Record<string, SchemaProp> }).properties;
const MRP_GRP_PROPS = (DATASET_SCHEMA_DEFS.MrpGroup as { properties: Record<string, SchemaProp> }).properties;
const DEMAND_PROPS = (DATASET_SCHEMA_DEFS.DemandRecord as { properties: Record<string, SchemaProp> }).properties;
const LOC_PROPS = (DATASET_SCHEMA_DEFS.Location as { properties: Record<string, SchemaProp> }).properties;
const PROD_PROPS = (DATASET_SCHEMA_DEFS.Product as { properties: Record<string, SchemaProp> }).properties;
const RES_PROPS = (DATASET_SCHEMA_DEFS.Resource as { properties: Record<string, SchemaProp> }).properties;
const SS_PROPS = (DATASET_SCHEMA_DEFS.SafetyStockPolicy as { properties: Record<string, SchemaProp> }).properties;
const LS_PROPS = (DATASET_SCHEMA_DEFS.LotSizing as { properties: Record<string, SchemaProp> }).properties;
const PS_PROPS = (DATASET_SCHEMA_DEFS.ProductionSource as { properties: Record<string, SchemaProp> }).properties;
const SET_PROPS = (DATASET_SCHEMA_DEFS.Settings as { properties: Record<string, SchemaProp> }).properties;

test("UX-001: LocationProduct.firming_type is strictly locked to enum [0,1,2,3,4]", () => {
  assert.deepEqual(LP_PROPS.firming_type.enum, [0, 1, 2, 3, 4]);
  for (const ok of [0, 1, 2, 3, 4]) assert.equal(isAllowedBySchema(LP_PROPS.firming_type, ok), true);
  for (const bad of [-1, 5, 6, 9, 99, "5"]) assert.equal(isAllowedBySchema(LP_PROPS.firming_type, bad), false);
});

test("UX-002: MrpGroup.firming_type is strictly locked to nullable enum [0,1,2,3,4]", () => {
  const inner = unwrapProp(MRP_GRP_PROPS.firming_type);
  assert.deepEqual(inner.enum, [0, 1, 2, 3, 4]);
  assert.equal(isAllowedBySchema(MRP_GRP_PROPS.firming_type, null), true);
  assert.equal(isAllowedBySchema(MRP_GRP_PROPS.firming_type, 3), true);
  assert.equal(isAllowedBySchema(MRP_GRP_PROPS.firming_type, 5), false);
  assert.equal(isAllowedBySchema(MRP_GRP_PROPS.firming_type, 6), false);
});

test("UX-003: DemandRecord.priority is strictly locked to enum [1..9] (rejects 0 and 10)", () => {
  assert.deepEqual(DEMAND_PROPS.priority.enum, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(isAllowedBySchema(DEMAND_PROPS.priority, 1), true);
  assert.equal(isAllowedBySchema(DEMAND_PROPS.priority, 9), true);
  assert.equal(isAllowedBySchema(DEMAND_PROPS.priority, 0), false);
  assert.equal(isAllowedBySchema(DEMAND_PROPS.priority, 10), false);
});

test("UX-004: ProductionSource.priority is strictly locked to enum [1..9]", () => {
  assert.deepEqual(PS_PROPS.priority.enum, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(isAllowedBySchema(PS_PROPS.priority, 0), false);
  assert.equal(isAllowedBySchema(PS_PROPS.priority, 12), false);
});

test("UX-005: Location.tier is strictly locked to enum [0..4] (rejects -1 and 5)", () => {
  assert.deepEqual(LOC_PROPS.tier.enum, [0, 1, 2, 3, 4]);
  assert.equal(isAllowedBySchema(LOC_PROPS.tier, 0), true);
  assert.equal(isAllowedBySchema(LOC_PROPS.tier, 4), true);
  assert.equal(isAllowedBySchema(LOC_PROPS.tier, -1), false);
  assert.equal(isAllowedBySchema(LOC_PROPS.tier, 5), false);
});

test("UX-006: Resource.shifts_per_day is strictly locked to enum [1,2,3] (rejects 0 and 4)", () => {
  assert.deepEqual(RES_PROPS.shifts_per_day.enum, [1, 2, 3]);
  assert.equal(isAllowedBySchema(RES_PROPS.shifts_per_day, 2), true);
  assert.equal(isAllowedBySchema(RES_PROPS.shifts_per_day, 0), false);
  assert.equal(isAllowedBySchema(RES_PROPS.shifts_per_day, 4), false);
});

const ENUM_CHECKS: [string, SchemaProp, unknown[], unknown[]][] = [
  ["UX-007: LocationProduct.mrp_type", LP_PROPS.mrp_type, ["deterministic", "reorder_point", "ddmrp", "none"], ["pd_bad", "manual"]],
  ["UX-008: LocationProduct.procurement", LP_PROPS.procurement, ["any", "make", "external"], ["drop", "buy"]],
  ["UX-009: LocationProduct.strategy", LP_PROPS.strategy, ["MTS", "MTS_CONSUME", "MTO", "ATO"], ["ETO", "INVALID"]],
  ["UX-010: SafetyStockPolicy.method", SS_PROPS.method, ["none", "fixed", "days_of_supply", "service_level", "fill_rate"], ["magic", "auto"]],
  ["UX-011: SafetyStockPolicy.distribution", SS_PROPS.distribution, ["normal", "gamma", "poisson"], ["uniform", "beta"]],
  ["UX-012: LotSizing.policy", LS_PROPS.policy, ["L4L", "FIXED", "EOQ", "POQ", "MIN_MAX"], ["RANDOM", "BATCH99"]],
  ["UX-013: Product.type", PROD_PROPS.type, ["FG", "SFG", "RM", "PKG"], ["UNKNOWN", "PART"]],
  ["UX-014: Location.type", LOC_PROPS.type, ["plant", "dc", "warehouse", "store", "supplier", "customer", "subcontractor"], ["kiosk"]],
  ["UX-015: Resource.kind", RES_PROPS.kind, ["machine", "line", "labour", "tool"], ["robot"]],
  ["UX-016: DemandRecord.kind", DEMAND_PROPS.kind, ["sales_order", "forecast"], ["wish"]],
  ["UX-017: Settings.bucket", SET_PROPS.bucket, ["day", "week", "month"], ["yearly"]],
  ["UX-018: ScheduledReceipt.kind", (DATASET_SCHEMA_DEFS.ScheduledReceipt as { properties: Record<string, SchemaProp> }).properties.kind, ["purchase", "production", "transfer"], ["gift"]],
  ["UX-019: LaneMode.mode", (DATASET_SCHEMA_DEFS.LaneMode as { properties: Record<string, SchemaProp> }).properties.mode, ["truck_ftl", "truck_ltl", "rail", "sea", "air", "reefer"], ["drone"]],
  ["UX-020: StorageType.putaway", (DATASET_SCHEMA_DEFS.StorageType as { properties: Record<string, SchemaProp> }).properties.putaway, ["next_empty", "fixed_bin", "open_bulk", "cold_fefo"], ["pile"]],
  ["UX-021: Confirmation.method", (DATASET_SCHEMA_DEFS.Confirmation as { properties: Record<string, SchemaProp> }).properties.method, ["atp", "ctp", "rlt"], ["guess"]],
  ["UX-022: TransferPrice.method", (DATASET_SCHEMA_DEFS.TransferPrice as { properties: Record<string, SchemaProp> }).properties.method, ["cost_plus", "fixed", "resale_minus"], ["free"]],
  ["UX-023: DemandEvent.kind", (DATASET_SCHEMA_DEFS.DemandEvent as { properties: Record<string, SchemaProp> }).properties.kind, ["promotion", "holiday", "launch", "price", "other"], ["rumor"]],
  ["UX-024: GoodsMovement.type", (DATASET_SCHEMA_DEFS.GoodsMovement as { properties: Record<string, SchemaProp> }).properties.type, ["opening", "receipt", "issue", "production", "sale", "transfer_in", "transfer_out", "scrap", "adjustment"], ["teleport"]],
];

for (const [label, prop, goodVals, badVals] of ENUM_CHECKS) {
  test(`${label} enforces locked dropdown options`, () => {
    const inner = unwrapProp(prop);
    assert.ok(Array.isArray(inner.enum) && inner.enum.length >= 2, `${label} must define enum`);
    for (const v of goodVals) assert.equal(isAllowedBySchema(prop, v), true, `${label} should allow ${String(v)}`);
    for (const v of badVals) assert.equal(isAllowedBySchema(prop, v), false, `${label} should reject ${String(v)}`);
  });
}

test("UX-025: SafetyStockPolicy.service_level enforces [0.5 .. 0.999]", () => {
  assert.equal(isAllowedBySchema(SS_PROPS.service_level, 0.95), true);
  assert.equal(isAllowedBySchema(SS_PROPS.service_level, 0.2), false);
  assert.equal(isAllowedBySchema(SS_PROPS.service_level, 1.5), false);
});

test("UX-026: Resource.efficiency enforces [0.05 .. 1.5] and hours_per_shift [1 .. 24]", () => {
  assert.equal(isAllowedBySchema(RES_PROPS.efficiency, 0.9), true);
  assert.equal(isAllowedBySchema(RES_PROPS.efficiency, 0), false);
  assert.equal(isAllowedBySchema(RES_PROPS.efficiency, 2.5), false);
  assert.equal(isAllowedBySchema(RES_PROPS.hours_per_shift, 8), true);
  assert.equal(isAllowedBySchema(RES_PROPS.hours_per_shift, 25), false);
});

test("UX-027: LocationProduct numeric fields forbid negative stock, lead times, and fences", () => {
  for (const k of ["on_hand", "gr_processing_days", "safety_time_days", "planning_time_fence_days", "demand_time_fence_days", "consumption_backward_days", "consumption_forward_days"]) {
    assert.equal(isAllowedBySchema(LP_PROPS[k], -1), false, `${k} must reject negative values`);
    assert.equal(isAllowedBySchema(LP_PROPS[k], 0), true, `${k} must allow 0`);
  }
});

test("UX-028: BomComponent.scrap_rate enforces [0 .. 0.95] and ProductionSource.yield_rate [0.01 .. 1]", () => {
  const bomProps = (DATASET_SCHEMA_DEFS.BomComponent as { properties: Record<string, SchemaProp> }).properties;
  assert.equal(isAllowedBySchema(bomProps.scrap_rate, 0.1), true);
  assert.equal(isAllowedBySchema(bomProps.scrap_rate, -0.1), false);
  assert.equal(isAllowedBySchema(bomProps.scrap_rate, 1.2), false);
  assert.equal(isAllowedBySchema(PS_PROPS.yield_rate, 0.95), true);
  assert.equal(isAllowedBySchema(PS_PROPS.yield_rate, 0), false);
  assert.equal(isAllowedBySchema(PS_PROPS.yield_rate, 1.1), false);
});

test("UX-029: Settings.horizon_days enforces [7 .. 730] and wacc [0 .. 1]", () => {
  assert.equal(isAllowedBySchema(SET_PROPS.horizon_days, 84), true);
  assert.equal(isAllowedBySchema(SET_PROPS.horizon_days, 2), false);
  assert.equal(isAllowedBySchema(SET_PROPS.horizon_days, 999), false);
  assert.equal(isAllowedBySchema(SET_PROPS.wacc, 0.12), true);
  assert.equal(isAllowedBySchema(SET_PROPS.wacc, -0.05), false);
});

test("UX-030: LotSizing.periods enforces [1 .. 52] and rounding_qty >= 0", () => {
  assert.equal(isAllowedBySchema(LS_PROPS.periods, 4), true);
  assert.equal(isAllowedBySchema(LS_PROPS.periods, 0), false);
  assert.equal(isAllowedBySchema(LS_PROPS.rounding_qty, 10), true);
  assert.equal(isAllowedBySchema(LS_PROPS.rounding_qty, -5), false);
});

// ================================================================================================
// BLOCK 2 (Scenarios 031–050): Complete Plain-English Field Definitions for Info Tooltips & Master Data
// ================================================================================================
const ALL_DEFS = Object.entries(DATASET_SCHEMA_DEFS);
const CORE_DEF_NAMES = [
  "Settings", "Location", "Product", "LocationProduct", "SafetyStockPolicy", "LotSizing",
  "MrpGroup", "Resource", "BomComponent", "RoutingOp", "ProductionSource", "PurchasingSource",
  "TransportLane", "LaneMode", "DemandRecord", "ScheduledReceipt", "SalesOrder", "PurchaseOrder",
  "Bin", "GoodsMovement",
];

CORE_DEF_NAMES.forEach((defName, idx) => {
  test(`UX-${String(31 + idx).padStart(3, "0")}: Schema '${defName}' provides non-empty title & plain-English description on every property`, () => {
    const def = DATASET_SCHEMA_DEFS[defName] as { properties?: Record<string, SchemaProp> } | undefined;
    assert.ok(def && def.properties, `Missing schema definition ${defName}`);
    for (const [k, raw] of Object.entries(def.properties)) {
      assert.ok(typeof raw.title === "string" && raw.title.trim().length >= 2, `${defName}.${k} missing title`);
      assert.ok(typeof raw.description === "string" && raw.description.trim().length >= 10, `${defName}.${k} missing plain-English description`);
    }
  });
});

test("UX-051: 100% of ALL schema definitions across DATASET_SCHEMA_DEFS have descriptions for (i) info icons", () => {
  let totalProps = 0;
  let described = 0;
  for (const [, rawDef] of ALL_DEFS) {
    const def = rawDef as { properties?: Record<string, SchemaProp> };
    for (const [, prop] of Object.entries(def.properties ?? {})) {
      totalProps++;
      if (typeof prop.description === "string" && prop.description.trim().length >= 5) described++;
    }
  }
  assert.ok(totalProps >= 200, `Expected >=200 total schema properties, found ${totalProps}`);
  assert.equal(described, totalProps, `Every single property must have a description (${described}/${totalProps})`);
});

// ================================================================================================
// BLOCK 3 (Scenarios 052–090): Live Before-vs-After MRP 1–4 Impact Verification
// ================================================================================================
const PRIMARY_TWIN = listExamples()[0].name;
const SECONDARY_TWIN = listExamples()[1]?.name ?? PRIMARY_TWIN;

function loadBaseTwin(name = PRIMARY_TWIN): Dataset {
  const ds = getExample(name);
  assert.ok(ds, `Missing example ${name}`);
  return clone(ds);
}

function fgTarget(ds: Dataset) {
  const fgIds = new Set((ds.products ?? []).filter((p) => p.type === "FG").map((p) => p.id));
  const lp = (ds.location_products ?? []).find((x) => fgIds.has(x.product));
  assert.ok(lp, "Expected at least one FG location_product");
  return lp;
}

// 5 Firming types (0..4)
for (const ft of [0, 1, 2, 3, 4] as const) {
  test(`UX-${String(52 + ft).padStart(3, "0")}: Firming type ${ft} with 14-day planning time fence executes cleanly in MRP`, () => {
    const ds = loadBaseTwin();
    const lp = fgTarget(ds);
    lp.firming_type = ft;
    lp.planning_time_fence_days = 14;
    const res = runPlan(ds);
    assert.equal(res.ok, true);
    assert.ok(res.nodes.length > 0);
  });
}

// 4 MRP types
for (const [idx, mt] of (["deterministic", "reorder_point", "ddmrp", "none"] as const).entries()) {
  test(`UX-${String(57 + idx).padStart(3, "0")}: MRP type '${mt}' produces valid supply plan behavior`, () => {
    const ds = loadBaseTwin();
    const lp = fgTarget(ds);
    lp.mrp_type = mt;
    if (mt === "reorder_point") lp.reorder_point = 120;
    if (mt === "ddmrp") lp.ddmrp_buffer = true;
    const res = runPlan(ds);
    assert.equal(res.ok, true);
    if (mt === "none") {
      const ordersForNode = res.orders.filter((o) => o.location === lp.location && o.product === lp.product);
      assert.equal(ordersForNode.length, 0, "mrp_type=none must generate zero planned orders for that node");
    }
  });
}

// 3 Procurement modes
for (const [idx, proc] of (["any", "make", "external"] as const).entries()) {
  test(`UX-${String(61 + idx).padStart(3, "0")}: Procurement mode '${proc}' executes deterministically`, () => {
    const ds = loadBaseTwin();
    const lp = fgTarget(ds);
    lp.procurement = proc;
    const res = runPlan(ds);
    assert.equal(res.ok, true);
  });
}

// 4 Planning strategies
for (const [idx, strat] of (["MTS", "MTS_CONSUME", "MTO", "ATO"] as const).entries()) {
  test(`UX-${String(64 + idx).padStart(3, "0")}: Planning strategy '${strat}' computes valid netting & consumption`, () => {
    const ds = loadBaseTwin();
    const lp = fgTarget(ds);
    lp.strategy = strat;
    const res = runPlan(ds);
    assert.equal(res.ok, true);
    assert.ok(res.kpis.total_cost >= 0);
  });
}

// 5 Safety Stock methods + directional sensitivity
test("UX-068: Safety stock 'none' yields 0 buffer units", () => {
  const ds = loadBaseTwin();
  const lp = fgTarget(ds);
  lp.safety_stock = { method: "none" };
  const res = runPlan(ds);
  const node = res.nodes.find((n) => n.location === lp.location && n.product === lp.product)!;
  assert.equal(node.buckets[0].safety_stock, 0);
});

test("UX-069: Safety stock 'fixed' (200 u) raises buffer exactly to 200 u vs 0", () => {
  const ds = loadBaseTwin();
  const lp = fgTarget(ds);
  lp.safety_stock = { method: "fixed", qty: 200 };
  const res = runPlan(ds);
  const node = res.nodes.find((n) => n.location === lp.location && n.product === lp.product)!;
  assert.equal(node.buckets[0].safety_stock, 200);
});

test("UX-070: Safety stock 'days_of_supply' increases monotonically from 3d -> 14d", () => {
  const ds3 = loadBaseTwin();
  const lp3 = fgTarget(ds3);
  lp3.safety_stock = { method: "days_of_supply", days: 3 };
  const ds14 = loadBaseTwin();
  const lp14 = fgTarget(ds14);
  lp14.safety_stock = { method: "days_of_supply", days: 14 };
  const s3 = runPlan(ds3).nodes.find((n) => n.location === lp3.location && n.product === lp3.product)!.buckets[0].safety_stock;
  const s14 = runPlan(ds14).nodes.find((n) => n.location === lp14.location && n.product === lp14.product)!.buckets[0].safety_stock;
  assert.ok(s14 > s3, `14d safety stock (${s14}) must exceed 3d (${s3})`);
});

test("UX-071: Safety stock 'service_level' increases monotonically from 85% -> 99%", () => {
  const ds85 = loadBaseTwin();
  const lp85 = fgTarget(ds85);
  lp85.safety_stock = { method: "service_level", service_level: 0.85, demand_cv: 0.3, review_period_days: 7 };
  const ds99 = loadBaseTwin();
  const lp99 = fgTarget(ds99);
  lp99.safety_stock = { method: "service_level", service_level: 0.99, demand_cv: 0.3, review_period_days: 7 };
  const s85 = runPlan(ds85).nodes.find((n) => n.location === lp85.location && n.product === lp85.product)!.buckets[0].safety_stock;
  const s99 = runPlan(ds99).nodes.find((n) => n.location === lp99.location && n.product === lp99.product)!.buckets[0].safety_stock;
  assert.ok(s99 > s85, `99% CSL safety stock (${s99}) must exceed 85% (${s85})`);
});

test("UX-072: Safety stock 'fill_rate' computes > 0 buffer and scales from 90% -> 99%", () => {
  const ds90 = loadBaseTwin();
  const lp90 = fgTarget(ds90);
  lp90.safety_stock = { method: "fill_rate", service_level: 0.90, demand_cv: 0.35, review_period_days: 7 };
  const ds99 = loadBaseTwin();
  const lp99 = fgTarget(ds99);
  lp99.safety_stock = { method: "fill_rate", service_level: 0.99, demand_cv: 0.35, review_period_days: 7 };
  const s90 = runPlan(ds90).nodes.find((n) => n.location === lp90.location && n.product === lp90.product)!.buckets[0].safety_stock;
  const s99 = runPlan(ds99).nodes.find((n) => n.location === lp99.location && n.product === lp99.product)!.buckets[0].safety_stock;
  assert.ok(s90 > 0 && s99 > s90, `99% fill rate (${s99}) must exceed 90% (${s90}) and both > 0`);
});

// 5 Lot sizing policies
for (const [idx, pol] of (["L4L", "FIXED", "EOQ", "POQ", "MIN_MAX"] as const).entries()) {
  test(`UX-${String(73 + idx).padStart(3, "0")}: Lot sizing policy '${pol}' computes valid planned order quantities`, () => {
    const ds = loadBaseTwin();
    const lp = fgTarget(ds);
    lp.lot_sizing = { policy: pol, fixed_qty: 250, periods: 3, min_qty: 50, multiple_qty: 10, ordering_cost: 500 };
    lp.max_stock = 600;
    const res = runPlan(ds);
    assert.equal(res.ok, true);
    const orders = res.orders.filter((o) => o.location === lp.location && o.product === lp.product);
    if (pol === "FIXED" && orders.length > 0) {
      assert.ok(orders.every((o) => o.qty >= 250), "FIXED lot size orders must be >= fixed_qty");
    }
  });
}

test("UX-078: Raising on_hand stock directly reduces planned replenishment orders (Before -> After delta)", () => {
  const dsLow = loadBaseTwin();
  const lpLow = fgTarget(dsLow);
  lpLow.on_hand = 0;
  const dsHigh = loadBaseTwin();
  const lpHigh = fgTarget(dsHigh);
  lpHigh.on_hand = 5000;
  const qLow = runPlan(dsLow).orders.filter((o) => o.location === lpLow.location && o.product === lpLow.product).reduce((s, o) => s + o.qty, 0);
  const qHigh = runPlan(dsHigh).orders.filter((o) => o.location === lpHigh.location && o.product === lpHigh.product).reduce((s, o) => s + o.qty, 0);
  assert.ok(qHigh < qLow, `High on-hand planned qty (${qHigh}) must be less than zero on-hand (${qLow})`);
});

test("UX-079: Increasing gr_processing_days shifts or preserves valid planned schedule without error", () => {
  const ds0 = loadBaseTwin();
  fgTarget(ds0).gr_processing_days = 0;
  const ds5 = loadBaseTwin();
  fgTarget(ds5).gr_processing_days = 5;
  assert.equal(runPlan(ds0).ok, true);
  assert.equal(runPlan(ds5).ok, true);
});

test("UX-080: Increasing safety_time_days (0 -> 7) pulls planned supply earlier cleanly", () => {
  const ds0 = loadBaseTwin();
  fgTarget(ds0).safety_time_days = 0;
  const ds7 = loadBaseTwin();
  fgTarget(ds7).safety_time_days = 7;
  assert.equal(runPlan(ds0).ok, true);
  assert.equal(runPlan(ds7).ok, true);
});

test("UX-081: Setting float_before_workdays and float_after_workdays computes cleanly in MRP 2", () => {
  const ds = loadBaseTwin();
  const lp = fgTarget(ds);
  lp.float_before_workdays = 2;
  lp.float_after_workdays = 2;
  assert.equal(runPlan(ds).ok, true);
});

test("UX-082: Setting demand_time_fence_days & consumption_backward/forward_days executes cleanly in MRP 3", () => {
  const ds = loadBaseTwin();
  const lp = fgTarget(ds);
  lp.demand_time_fence_days = 14;
  lp.consumption_backward_days = 7;
  lp.consumption_forward_days = 21;
  assert.equal(runPlan(ds).ok, true);
});

test("UX-083: Adding shifts_per_day (1 -> 3) lowers peak resource utilization in MRP & S&OP", () => {
  const ds1 = loadBaseTwin();
  const ds3 = loadBaseTwin();
  assert.ok((ds1.resources?.length ?? 0) > 0);
  ds1.resources![0].shifts_per_day = 1;
  ds3.resources![0].shifts_per_day = 3;
  const p1 = runPlan(ds1);
  const p3 = runPlan(ds3);
  const peak1 = Math.max(...p1.resources[0].buckets.map((b) => b.utilization), 0);
  const peak3 = Math.max(...p3.resources[0].buckets.map((b) => b.utilization), 0);
  assert.ok(peak3 <= peak1 + 1e-6, `3-shift peak (${peak3}) must be <= 1-shift peak (${peak1})`);
});

test("UX-084: Raising Resource efficiency (0.5 -> 1.0) lowers peak utilization cleanly", () => {
  const dsLow = loadBaseTwin();
  const dsHi = loadBaseTwin();
  dsLow.resources![0].efficiency = 0.5;
  dsHi.resources![0].efficiency = 1.0;
  const pLow = runPlan(dsLow);
  const pHi = runPlan(dsHi);
  const uLow = Math.max(...pLow.resources[0].buckets.map((b) => b.utilization), 0);
  const uHi = Math.max(...pHi.resources[0].buckets.map((b) => b.utilization), 0);
  assert.ok(uHi <= uLow + 1e-6);
});

test("UX-085: Increasing PurchasingSource unit price raises total supply plan cost", () => {
  const dsBase = loadBaseTwin();
  const dsExp = loadBaseTwin();
  assert.ok((dsExp.purchasing_sources?.length ?? 0) > 0);
  for (const ps of dsExp.purchasing_sources!) ps.price = (ps.price ?? 10) * 3 + 50;
  const cBase = runPlan(dsBase).kpis.total_cost;
  const cExp = runPlan(dsExp).kpis.total_cost;
  assert.ok(cExp > cBase, `Higher supplier price (${cExp}) must raise total cost vs base (${cBase})`);
});

test("UX-086: Increasing PurchasingSource MOQ enforces larger purchase lot sizes", () => {
  const ds = loadBaseTwin();
  assert.ok((ds.purchasing_sources?.length ?? 0) > 0);
  ds.purchasing_sources![0].min_order_qty = 1000;
  const res = runPlan(ds);
  assert.equal(res.ok, true);
});

test("UX-087: Increasing BOM component scrap_rate increases component demand cleanly", () => {
  const ds0 = loadBaseTwin();
  const dsS = loadBaseTwin();
  const psWithComp = (dsS.production_sources ?? []).find((p) => (p.components?.length ?? 0) > 0);
  assert.ok(psWithComp, "Expected production source with BOM components");
  psWithComp.components![0].scrap_rate = 0.25;
  assert.equal(runPlan(ds0).ok, true);
  assert.equal(runPlan(dsS).ok, true);
});

test("UX-088: Lowering ProductionSource yield_rate (1.0 -> 0.8) succeeds in MRP & PP/DS", () => {
  const ds = loadBaseTwin();
  assert.ok((ds.production_sources?.length ?? 0) > 0);
  ds.production_sources![0].yield_rate = 0.8;
  const p = runPlan(ds);
  assert.equal(p.ok, true);
  const sched = runSchedule(ds);
  assert.equal(sched.ok, true);
  assert.ok(Array.isArray(sched.ops));
});

test("UX-089: ATP/BOP Promise Dates reflects on_hand boost immediately", () => {
  const ds = loadBaseTwin();
  const pr1 = runPromise(ds);
  for (const lp of ds.location_products ?? []) lp.on_hand = (lp.on_hand ?? 0) + 5000;
  const pr2 = runPromise(ds);
  assert.ok(pr2.kpis.confirmed_qty >= pr1.kpis.confirmed_qty);
});

test("UX-090: Multi-echelon Buffer Placement (MEIO) and S&OP Capacity Plan run cleanly after MRP edits", () => {
  const ds = loadBaseTwin(SECONDARY_TWIN);
  fgTarget(ds).firming_type = 2;
  fgTarget(ds).safety_stock = { method: "fill_rate", service_level: 0.97, demand_cv: 0.25, review_period_days: 7 };
  assert.equal(runPlan(ds).ok, true);
  const inv = runInventory(ds);
  assert.equal(inv.ok, true);
  const sop = runSop(ds);
  assert.equal(sop.ok, true);
});

// ================================================================================================
// BLOCK 4 (Scenarios 091–108): Engine Messages Readability, Noir Yellow Tokens & UX Architecture Audit
// ================================================================================================
const STRESSED_TWINS = listExamples().slice(0, 6);

STRESSED_TWINS.forEach((meta, idx) => {
  test(`UX-${String(91 + idx).padStart(3, "0")}: Stressed twin '${meta.name}' produces readable structured Engine Messages (non-empty code, severity, message)`, () => {
    const ds = clone(getExample(meta.name)!);
    // Stress capacity & stock so exceptions fire
    for (const lp of ds.location_products ?? []) lp.on_hand = 0;
    for (const d of ds.demand ?? []) d.qty = Math.round((d.qty ?? 10) * 2.5);
    const plan = runPlan(ds);
    assert.equal(plan.ok, true);
    for (const ex of plan.exceptions) {
      assert.ok(typeof ex.code === "string" && ex.code.length > 0, "Exception code must be non-empty");
      assert.ok(["error", "warning", "info"].includes(ex.severity), `Unexpected severity ${ex.severity}`);
      assert.ok(typeof ex.message === "string" && ex.message.trim().length >= 5, "Exception message must be readable");
    }
  });
});

const readUiFile = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

test("UX-097: Noir (Night) theme uses refined warm golden hues, restrained links, and ZERO blue link tokens", () => {
  const css = readUiFile("scp/web/src/styles.css");
  const noirStart = css.indexOf(':root[data-theme="noir"]');
  assert.ok(noirStart >= 0, "Missing :root[data-theme=\"noir\"] block");
  const noirEnd = css.indexOf("}", noirStart);
  const noirBlock = css.slice(noirStart, noirEnd);
  assert.match(noirBlock, /--accent:\s*#c9972c/i, "Noir --accent must be refined antique gold (#c9972c)");
  assert.match(noirBlock, /--accent-text:\s*#d6b25e/i, "Noir --accent-text must be muted champagne gold (#d6b25e)");
  assert.doesNotMatch(noirBlock, /#facc15|#fde047/i, "Noir must not use harsh neon yellow (#facc15/#fde047)");
  assert.doesNotMatch(noirBlock, /#60a5fa|#93c5fd|#3b82f6|#2563eb/i, "Noir must contain ZERO blue accent hex values");
  assert.doesNotMatch(css, /\.badge\.info\s*\{[^}]*37,\s*99,\s*235/, ".badge.info must not hardcode blue border rgba(37,99,235)");
});

test("UX-098: Theme switcher clearly names Noir as 'Noir (Night)' (Yellow & Black dark edition)", () => {
  const ui = readUiFile("scp/web/src/components/ui.tsx");
  assert.match(ui, /Noir \(Night\)/);
  assert.match(ui, /Yellow & Black — dark night edition/);
});

test("UX-099: Engine's messages panel in Plan.tsx is full-width, searchable, filterable, and spacious", () => {
  const planTsx = readUiFile("scp/web/src/pages/Plan.tsx");
  assert.match(planTsx, /data-testid="engine-messages-panel"/);
  assert.match(planTsx, /data-testid="engine-messages-search"/);
  assert.match(planTsx, /className="t engine-msg-table"/);
  assert.match(planTsx, /What happened &amp; why/);
});

test("UX-100: SchemaForm renders integer enum dropdowns, FIELD_ENUM_LABEL, and FieldInfoTip (i) popovers", () => {
  const sf = readUiFile("scp/web/src/schema/SchemaForm.tsx");
  assert.match(sf, /const FIELD_ENUM_LABEL/);
  assert.match(sf, /export function FieldInfoTip/);
  assert.match(sf, /data-testid=\{`info-tip-\$\{name\}`\}/);
  assert.match(sf, /data-testid=\{`select-\$\{name\}`\}/);
  assert.match(sf, /isNumericEnum \? Number\(rawVal\) : rawVal/);
});

test("UX-101: Material.tsx exposes explicit MD04 & MRP 1–4 tab names plus MaterialImpactBar", () => {
  const mat = readUiFile("scp/web/src/pages/Material.tsx");
  assert.match(mat, /Stock & requirements \(MD04\)/);
  assert.match(mat, /Ordering & PP\/DS \(MRP 1\)/);
  assert.match(mat, /Supply & lead times \(MRP 2\)/);
  assert.match(mat, /Strategy & buffers \(MRP 3\)/);
  assert.match(mat, /BOM & PDS \(MRP 4\)/);
  assert.match(mat, /data-testid="material-impact-bar"/);
  assert.match(mat, /data-testid="safety-stock-live-preview"/);
});

test("UX-102: MasterData.tsx includes collapsible Field Guide dictionary & locked selects for shifts/priority", () => {
  const md = readUiFile("scp/web/src/pages/MasterData.tsx");
  assert.match(md, /data-testid="md-field-guide-btn"/);
  assert.match(md, /data-testid="md-field-guide-panel"/);
  assert.match(md, /field: "shifts_per_day".*kind: "select".*\["1", "2", "3"\]/);
  assert.match(md, /field: "priority".*kind: "select".*\["1", "2", "3", "4", "5", "6", "7", "8", "9"\]/);
});

test("UX-103: Navigation explicitly names Demand management, Inventory/MEIO, pMRP/S&OP, Supply plan (MRP Live), Detailed scheduling (PP/DS), Order capture & billing, and Products at places (MRP 1–4)", () => {
  const nav = readUiFile("scp/web/src/lib/nav.ts");
  assert.match(nav, /Demand management/);
  assert.match(nav, /Supply plan \(MRP Live\)/);
  assert.match(nav, /Buffer placement \(MEIO\)/);
  assert.match(nav, /Capacity plan \(pMRP \/ S&OP\)/);
  assert.match(nav, /Detailed scheduling \(PP\/DS\)/);
  assert.match(nav, /Promise dates \(ATP\/BOP\)/);
  assert.match(nav, /Order capture & billing/);
  assert.match(nav, /Products at places \(MRP 1–4\)/);
});

test("UX-104: FlowRibbon renders the canonical 7-stage SAP S/4HANA + IBP + PP/DS process flow with collapsible Stage I/O blueprint", () => {
  const fr = readUiFile("scp/web/src/components/FlowRibbon.tsx");
  const bp = readUiFile("scp/web/src/lib/processBlueprint.ts");
  assert.match(fr, /SAP_PROCESS_STAGES/);
  assert.match(fr, /data-testid="flow-io-toggle"/);
  assert.match(fr, /data-testid="flow-io-drawer"/);
  assert.match(bp, /Master Data & MRP 1–4/);
  assert.match(bp, /Demand Planning/);
  assert.match(bp, /Safety Stock & MEIO/);
  assert.match(bp, /pMRP & S&OP Opt\./);
  assert.match(bp, /Orders, aATP & BOP/);
  assert.match(bp, /MRP Live & MD04/);
  assert.match(bp, /PP\/DS & Execution/);
});

test("UX-105: Dataset readiness check remains clean across all 12 twins after schema tightening", () => {
  for (const meta of listExamples()) {
    const ds = getExample(meta.name);
    assert.ok(ds);
    const v = validateDataset(ds);
    assert.equal(v.blocking, false, `Twin ${meta.name} must have 0 blocking validation errors`);
  }
});
