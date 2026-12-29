import assert from "node:assert/strict";
import test from "node:test";
import { canonicalPlanInput } from "../../server/engine/plan/input.ts";
import { runPlan } from "../../server/engine/core.ts";
import { buildGraph } from "../../server/engine/plan/network.ts";
import { productionOrderCost, rollUp } from "../../server/engine/plan/costing.ts";
import { needs } from "../../server/engine/plan/structure.ts";
import { demandFlows } from "../../server/engine/plan/rates.ts";
import { earliestToolSlot, Hours, Machines } from "../../server/engine/plan/hours.ts";
import { applyModifiers, roundingStep } from "../../server/engine/plan/lotsize.ts";
import { safetyFactor } from "../../server/engine/plan/safety.ts";
import { normalInv } from "../../server/engine/plan/stats.ts";
import { hoursPerWorkdayPerUnit } from "../../server/engine/plan/leadtime.ts";
import { SalesLimits } from "../../server/engine/plan/limits.ts";
import { expiringLots, heldExpiringLots } from "../../server/engine/plan/lots.ts";
import { sizeAll } from "../../server/engine/plan/ddbuffer.ts";
import { dayCapacity, toDay, WorkCalendar } from "../../server/engine/plan/time.ts";
import { LinearProgram } from "../../server/engine/lp.ts";
import { runSchedule } from "../../server/engine/schedule.ts";
import { buildResourceClock } from "../../server/engine/schedule/clock.ts";
import { buildOrderSpecs } from "../../server/engine/schedule/orders.ts";
import { placeStock, type Stage } from "../../server/engine/placement.ts";
import type { Dataset } from "../../server/types.ts";

const START = "2027-01-04"; // Monday

function base(over: Record<string, any> = {}): Dataset {
  return {
    settings: {
      currency: "INR",
      planning_start: START,
      horizon_days: 28,
      bucket: "week",
      week_start: 0,
      wacc: 0.12,
      holding_spread: 0.08,
      default_service_level: 0.95,
      default_lot_policy: "L4L",
      default_lot_periods: 1,
      working_day_fences: true,
      ...(over.settings ?? {}),
    },
    calendars: over.calendars ?? [{ id: "CAL", workdays: [0, 1, 2, 3, 4], holidays: [] }],
    locations: over.locations ?? [{ id: "P", type: "plant", calendar: "CAL" }],
    products: over.products ?? [{ id: "FG", type: "FG", base_uom: "EA", standard_cost: 100 }],
    location_products: over.location_products ?? [{ location: "P", product: "FG", on_hand: 0 }],
    resources: over.resources ?? [],
    production_sources: over.production_sources ?? [],
    purchasing_sources: over.purchasing_sources ?? [],
    lanes: over.lanes ?? [],
    demand: over.demand ?? [],
    receipts: over.receipts ?? [],
    batches: over.batches ?? [],
    movements: over.movements ?? [],
    quality_lots: over.quality_lots ?? [],
    allocations: over.allocations ?? [],
    history: over.history ?? [],
    ...Object.fromEntries(Object.entries(over).filter(([k]) => !["settings", "calendars", "locations", "products", "location_products", "resources", "production_sources", "purchasing_sources", "lanes", "demand", "receipts", "batches", "movements", "quality_lots", "allocations", "history"].includes(k))),
  } as unknown as Dataset;
}

const near = (a: number, b: number, msg: string, tol = 1e-6) =>
  assert.ok(Math.abs(a - b) <= tol, `${msg}: got ${a}, expected ${b}`);

// ---- EP-5: multi-hop ATO keeps apart what a delivery that can start needs and what waits ----
// P(ATO) -> DC(ATO) -> K. Forecast F1 = 100 spread across 7d? Put SO1=20, SO2=20, and F1=100 on the same day.
// Consumed forecast at K/DC = 100 - (20 + 20) = 60. Ordered = 40.
// DC emits TO(40, convertible=true) and TO(60, convertible=false).
// P must split into MO(40, convertible=true) and MO(60, convertible=false) — never merging forecast into ordered.
test("EP-5 multi-hop ATO preserves ordered vs forecast split across transfer hops", () => {
  const ds = base({
    settings: { default_lot_policy: "L4L", horizon_days: 42 },
    locations: [
      { id: "P", type: "plant", calendar: "CAL" },
      { id: "DC", type: "dc", calendar: "CAL" },
      { id: "K", type: "customer", calendar: "CAL" },
    ],
    products: [{ id: "X", type: "FG", base_uom: "EA", standard_cost: 50 }],
    location_products: [
      { location: "P", product: "X", on_hand: 0, strategy: "ATO" },
      { location: "DC", product: "X", on_hand: 0, strategy: "ATO" },
    ],
    production_sources: [{ id: "MK-X", location: "P", product: "X", components: [], operations: [], fixed_lead_time_workdays: 1 }],
    lanes: [
      { id: "P-DC", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 0, default: true }] },
      { id: "DC-K", origin: "DC", destination: "K", modes: [{ mode: "truck_ftl", transit_days: 0, default: true }] },
    ],
    demand: [
      { id: "F1", kind: "forecast", location: "K", product: "X", date: "2027-01-18", qty: 100, period_days: 1 },
      { id: "SO1", kind: "sales_order", location: "K", product: "X", date: "2027-01-18", qty: 20 },
      { id: "SO2", kind: "sales_order", location: "K", product: "X", date: "2027-01-18", qty: 20 },
    ],
  });
  const plan = runPlan(ds);
  const pMakes = plan.orders.filter((o) => o.kind === "make" && o.location === "P" && o.product === "X");
  assert.deepEqual(
    pMakes.map((o) => [o.qty, o.convertible]).sort((a, b) => Number(a[0]) - Number(b[0])),
    [[40, true], [60, false]],
  );
  // With DC making to stock, the 40 ordered and the 12 forecast leave P together: TO(52, convertible=true). A delivery that can
  // start needs all it carries, so P makes MO(52, true). Holding 12 of it back would let 52 be sent of which 40 can be made.
  const dsMixed = base({
    settings: { default_lot_policy: "L4L", horizon_days: 42 },
    locations: [
      { id: "P", type: "plant", calendar: "CAL" },
      { id: "DC", type: "dc", calendar: "CAL" },
      { id: "K", type: "customer", calendar: "CAL" },
    ],
    products: [{ id: "X", type: "FG", base_uom: "EA", standard_cost: 50 }],
    location_products: [
      { location: "P", product: "X", on_hand: 0, strategy: "ATO" },
      { location: "DC", product: "X", on_hand: 0, strategy: "MTS_CONSUME" },
    ],
    production_sources: [{ id: "MK-X", location: "P", product: "X", components: [], operations: [], fixed_lead_time_workdays: 1 }],
    lanes: [
      { id: "P-DC", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 0, default: true }] },
      { id: "DC-K", origin: "DC", destination: "K", modes: [{ mode: "truck_ftl", transit_days: 0, default: true }] },
    ],
    demand: [
      { id: "F1", kind: "forecast", location: "K", product: "X", date: "2027-01-18", qty: 52, period_days: 1 },
      { id: "SO1", kind: "sales_order", location: "K", product: "X", date: "2027-01-18", qty: 20 },
      { id: "SO2", kind: "sales_order", location: "K", product: "X", date: "2027-01-18", qty: 20 },
    ],
  });
  const mixedMakes = runPlan(dsMixed).orders.filter((o) => o.kind === "make" && o.location === "P" && o.product === "X");
  assert.deepEqual(
    mixedMakes.map((o) => [o.qty, o.convertible]).sort((a, b) => Number(a[0]) - Number(b[0])),
    [[52, true]],
  );
});

// ---- EP-3: plan/input.ts uses quality_lots as single QM hold source (no double-count with stock_type=quality movement) ----
// 100 on_hand, 30 open quality_lots, plus a matching quality movement of 30 dated before start.
// quality_in_planning=false -> 100 - 30 = 70; quality_in_planning=true -> 100.
test("EP-3 canonicalPlanInput does not double-count inspection stock against quality movements", () => {
  const mk = (qm: boolean) => base({
    execution: { quality_in_planning: qm },
    location_products: [{ location: "P", product: "FG", on_hand: 100 }],
    quality_lots: [{ id: "QL-1", location: "P", product: "FG", remaining_qty: 30, status: "open" }],
    movements: [{ id: "M-Q", type: "status", date: "2027-01-03", location: "P", product: "FG", qty: 30, stock_type: "quality" }],
  });
  assert.equal(canonicalPlanInput(mk(false)).location_products[0].on_hand, 70);
  assert.equal(canonicalPlanInput(mk(true)).location_products[0].on_hand, 100);
});

// ---- EP-6: expired order_stock excluded in plan/input.ts; heldExpiringLots kept separate from free expiringLots ----
// Batch B1 expires 2027-01-08 < planning_start 2027-01-10. order_stock for SO1 = 10 -> usable order_stock = 0.
test("EP-6 expired held order_stock is stripped and heldExpiringLots is separate from expiringLots", () => {
  const ds = base({
    settings: { planning_start: "2027-01-10" },
    products: [{ id: "FG", type: "FG", base_uom: "EA", batches: true, standard_cost: 10 }],
    location_products: [{ location: "P", product: "FG", on_hand: 0, order_stock: [{ order: "SO1", qty: 10 }] }],
    batches: [{ product: "FG", id: "B1", expires_on: "2027-01-08" }],
    movements: [{ id: "M1", type: "receipt", date: "2027-01-01", location: "P", product: "FG", qty: 10, batch: "B1", sales_order: "SO1" }],
  });
  const data = canonicalPlanInput(ds);
  assert.equal(data.location_products[0].order_stock[0].qty, 0);
  assert.equal(expiringLots(data).size, 0);
  assert.equal(heldExpiringLots(data).get("P\u0001FG\u0001SO1")?.[0]?.[1], 10);
});

// ---- EP-9: crew with 0 available hours (capacity_changes units=0 over 1,100+ days) produces violation and unscheduled order, not silent uncrewed run ----
test("EP-9 crew with zero available hours blocks scheduling and logs violation", () => {
  const ds = base({
    calendars: [{ id: "CAL", workdays: [0, 1, 2, 3, 4], holidays: [] }],
    resources: [
      { id: "M1", location: "P", kind: "machine", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true, calendar: "CAL" },
      {
        id: "CREW-CLOSED",
        location: "P",
        kind: "labor",
        units: 1,
        shifts_per_day: 1,
        hours_per_shift: 8,
        finite: true,
        calendar: "CAL",
        capacity_changes: [{ valid_from: "2027-01-04", valid_to: "2031-12-31", units: 0 }],
      },
    ],
    production_sources: [{
      id: "MK",
      location: "P",
      product: "FG",
      components: [],
      fixed_lead_time_workdays: 1,
      operations: [{ seq: 10, resource: "M1", run_hours_per_unit: 1, labor_resource: "CREW-CLOSED", labor_hours_per_unit: 1 }],
    }],
    demand: [{ id: "SO1", kind: "sales_order", location: "P", product: "FG", date: "2027-01-08", qty: 4 }],
  });
  const sched = runSchedule(ds, { forceRule: "edd" });
  assert.equal(sched.orders.length, 1);
  assert.ok(sched.violations.some((v) => /crew or tool unavailable/i.test(v)), `expected crew violation, got ${JSON.stringify(sched.violations)}`);
  const ord = sched.orders[0];
  assert.equal(ord.finish_date, null);
  assert.equal(ord.tardy, true);
  assert.equal(ord.late_qty, 4);
  assert.equal(sched.ops.length, 0);
});

// ---- EP-10: Machines.unbook() ignores absent or forged slot sharing [start, end) ----
// Book s1=[6,10] and s2=[10,14]. Calling unbook(fakeSlot with start=10,end=14) must be a no-op;
// next job s3 (4h) must start at 14, not 10.
test("EP-10 Machines.unbook matches by identity and never removes unrelated block", () => {
  const ds = canonicalPlanInput(base({
    resources: [{ id: "M1", location: "P", kind: "machine", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true }],
  }));
  const machines = new Machines(ds, toDay(START), 0);
  const job = { on: ["M1"], work: 4, setup: 0, tools: [], labor: null, labor_hours: 0 };
  const s1 = machines.first(job, 6, "FG", "G")!;
  machines.book(s1, 0, "FG", "G", "O1", []);
  const s2 = machines.first(job, 6, "FG", "G")!;
  assert.equal(s2.start, 10);
  assert.equal(s2.end, 14);
  machines.book(s2, 0, "FG", "G", "O2", []);
  // Forged slot with same start/end as s2 must NOT delete s2.
  machines.unbook({ ...s2 }, []);
  // Completely absent slot must NOT splice(-1, 1) and delete s2.
  machines.unbook({ ...s2, start: 99, end: 103 }, []);
  const s3 = machines.first(job, 6, "FG", "G")!;
  assert.ok(s3.start >= 14 - 1e-6, `expected s3.start >= 14, got ${s3.start}`);
});

// ---- EP-11: sweep-line multi-unit tool check checks peak simultaneous occupancy, not raw overlap count ----
// T1(units=2) booked [6,14] and [30,38]. Candidate [6,62) has max occupancy 1 < 2 at every instant -> fits at 6!
// Triple [10,20], [15,25], [20,30] has occupancy 2 across [15,25) -> [6,35) pushes to 25.
test("EP-11 earliestToolSlot sweep-line handles disjoint and cascading multi-unit intervals", () => {
  assert.equal(earliestToolSlot([{ start: 6, end: 14 }, { start: 30, end: 38 }], 6, 62, 2), 6);
  assert.equal(earliestToolSlot([{ start: 10, end: 20 }, { start: 15, end: 25 }, { start: 20, end: 30 }], 6, 35, 2), 25);
  assert.equal(earliestToolSlot([{ start: 6, end: 14 }, { start: 6, end: 20 }], 6, 30, 2), 14);
  // Touching [a,b),[b,c) do not overlap.
  assert.equal(earliestToolSlot([{ start: 6, end: 10 }, { start: 10, end: 14 }], 6, 14, 1), 14);
  assert.equal(earliestToolSlot([{ start: 6, end: 10 }, { start: 10, end: 14 }], 6, 14, 2), 6);
  // 250 disjoint intervals on 2-unit tool still allow slot at 6 in O(k log k) (no 200-iter silent fallback).
  const many = Array.from({ length: 250 }, (_, i) => ({ start: 6 + i * 10, end: 10 + i * 10 }));
  assert.equal(earliestToolSlot(many, 6, 2600, 2), 6);
});

// ---- EP-12: productionOrderCost includes op.tools cost; rollUp topologically orders co-product producer -> consumer ----
// Machine 100/h, Tool 50/h, 1h/unit, qty=1 -> [150, 0].
// Co-product: A (llc=0) uses RM (std 100), produces A (40% share) + CO (60% share, 1 per A).
// Z (llc=1) uses 1 CO; FG2 (llc=0) uses 1 Z.
// Hand-worked: run(A) = 100 -> CO = 60, Z = 60, FG2 = 60, A = 40.
test("EP-12 productionOrderCost includes tool cost and rollUp orders co-product producer before consumer", () => {
  const ds = canonicalPlanInput(base({
    products: [
      { id: "RM", type: "RM", standard_cost: 100 },
      { id: "A", type: "FG" },
      { id: "CO", type: "SFG" },
      { id: "Z", type: "SFG" },
      { id: "FG2", type: "FG" },
    ],
    location_products: [
      { location: "P", product: "RM", on_hand: 0 },
      { location: "P", product: "A", on_hand: 0 },
      { location: "P", product: "CO", on_hand: 0 },
      { location: "P", product: "Z", on_hand: 0 },
      { location: "P", product: "FG2", on_hand: 0 },
    ],
    resources: [
      { id: "M1", location: "P", kind: "machine", units: 1, cost_per_hour: 100 },
      { id: "T1", location: "P", kind: "tool", units: 1, cost_per_hour: 50 },
    ],
    production_sources: [
      {
        id: "MK-TOOL",
        location: "P",
        product: "A",
        components: [{ product: "RM", qty: 1 }],
        operations: [{ seq: 10, resource: "M1", run_hours_per_unit: 1, tools: ["T1"] }],
      },
      {
        id: "MK-CO",
        location: "P",
        product: "A",
        components: [{ product: "RM", qty: 1 }],
        co_products: [{ product: "CO", qty: 1, cost_share: 0.6 }],
        operations: [],
      },
      { id: "MK-Z", location: "P", product: "Z", components: [{ product: "CO", qty: 1 }], operations: [] },
      { id: "MK-FG2", location: "P", product: "FG2", components: [{ product: "Z", qty: 1 }], operations: [] },
    ],
  }));
  assert.deepEqual(productionOrderCost(ds, "MK-TOOL", 1), [150, 0]);
  // Roll-up dataset with only MK-CO, MK-Z, MK-FG2 so A's first option is MK-CO.
  const dsCo = canonicalPlanInput(base({
    products: [
      { id: "RM", type: "RM", standard_cost: 100 },
      { id: "A", type: "FG" },
      { id: "CO", type: "SFG" },
      { id: "Z", type: "SFG" },
      { id: "FG2", type: "FG" },
    ],
    location_products: ["RM", "A", "CO", "Z", "FG2"].map((product) => ({ location: "P", product, on_hand: 0 })),
    production_sources: [
      { id: "MK-CO", location: "P", product: "A", components: [{ product: "RM", qty: 1 }], co_products: [{ product: "CO", qty: 1, cost_share: 0.6 }], operations: [] },
      { id: "MK-Z", location: "P", product: "Z", components: [{ product: "CO", qty: 1 }], operations: [] },
      { id: "MK-FG2", location: "P", product: "FG2", components: [{ product: "Z", qty: 1 }], operations: [] },
    ],
  }));
  const val = rollUp(dsCo, buildGraph(dsCo));
  near(val.unitValue.get("P\u0001CO")!, 60, "CO");
  near(val.unitValue.get("P\u0001Z")!, 60, "Z");
  near(val.unitValue.get("P\u0001FG2")!, 60, "FG2");
  near(val.unitValue.get("P\u0001A")!, 40, "A");
});

// ---- EP-13: phantom recursion preserves qty for bom_alternatives; yield_rate/scrap invalid values throw ----
test("EP-13 needs passes qty through phantom recursion and input rejects invalid yield/scrap", () => {
  const ds = canonicalPlanInput(base({
    products: [
      { id: "FG", type: "FG" },
      { id: "PH", type: "SFG" },
      { id: "C1", type: "RM" },
      { id: "C2", type: "RM" },
    ],
    location_products: [
      { location: "P", product: "FG", on_hand: 0 },
      { location: "P", product: "PH", on_hand: 0, phantom: true },
    ],
    production_sources: [
      { id: "MK-FG", location: "P", product: "FG", components: [{ product: "PH", qty: 1 }], operations: [] },
      {
        id: "MK-PH",
        location: "P",
        product: "PH",
        components: [{ product: "C1", qty: 1 }],
        bom_alternatives: [{ from_qty: 100, to_qty: null, components: [{ product: "C2", qty: 1 }] }],
        operations: [],
      },
    ],
  }));
  const mkFg = ds.productionSourceById.get("MK-FG")!;
  assert.deepEqual(needs(ds, mkFg, toDay(START), [], 50).map((n) => n.product), ["C1"]);
  assert.deepEqual(needs(ds, mkFg, toDay(START), [], 200).map((n) => n.product), ["C2"]);

  for (const psOver of [
    { yield_rate: 0 },
    { yield_rate: -0.2 },
    { yield_rate: 1.5 },
    { scrap_rate: 1 },
    { scrap_rate: -0.1 },
    { scrap_rate: Number.NaN },
    { operations: [{ seq: 10, scrap: 1 }] },
    { components: [{ product: "C1", qty: 1, scrap_rate: 1 }] },
  ]) {
    assert.throws(
      () => canonicalPlanInput(base({
        production_sources: [{ id: "BAD", location: "P", product: "FG", components: [], operations: [], ...psOver }],
      })),
      RangeError,
      `expected RangeError for ${JSON.stringify(psOver)}`,
    );
  }
});

// ---- EP-14: quota split preserves parent variance; ASSEMBLY with cv=null does not double-count forecast variance ----
// Parent A: direct mean = 100 / 28 = 3.571428571... /d? Use demand=100 over 100d -> own = 1/d, defaultCv = 0.3:
// std_week = 0.3 * 1 * sqrt(7) -> var = (0.3 * sqrt(7))^2 = 0.09 * 7 = 0.63.
// 50/50 quota split of A into RM (both sources use 1 RM per A):
// RM must have var = (0.5 + 0.5)^2 * 0.63 = 0.63 (NOT 0.5^2 * 0.63 + 0.5^2 * 0.63 = 0.315!).
// Also for ASSEMBLY node B with own forecast = 1/d (covered by parent demand inMean = 1/d, inVar = 0.63):
// B must have variance = 0.63 (NOT 0.63 + 0.63 = 1.26!).
test("EP-14 demandFlows aggregates quota-split weights before squaring and avoids ASSEMBLY double-counting", () => {
  const ds = canonicalPlanInput(base({
    settings: { horizon_days: 100 },
    products: [{ id: "A", type: "FG" }, { id: "RM", type: "RM" }],
    location_products: [
      { location: "P", product: "A", on_hand: 0 },
      { location: "P", product: "RM", on_hand: 0 },
    ],
    production_sources: [
      { id: "S1", location: "P", product: "A", quota: 0.5, components: [{ product: "RM", qty: 1 }], operations: [] },
      { id: "S2", location: "P", product: "A", quota: 0.5, components: [{ product: "RM", qty: 1 }], operations: [] },
    ],
    demand: [{ id: "F1", kind: "forecast", location: "P", product: "A", date: START, qty: 100, period_days: 100 }],
  }));
  const f = demandFlows(ds, buildGraph(ds), toDay(START), toDay(START) + 100);
  near(f.var.get("P\u0001A")!, 0.63, "A variance");
  near(f.var.get("P\u0001RM")!, 0.63, "RM variance with 50/50 split");

  const dsAsm = canonicalPlanInput(base({
    settings: { horizon_days: 100 },
    products: [{ id: "TOP", type: "FG" }, { id: "ASM", type: "SFG" }],
    location_products: [
      { location: "P", product: "TOP", on_hand: 0 },
      { location: "P", product: "ASM", on_hand: 0, strategy: "ASSEMBLY" },
    ],
    production_sources: [
      { id: "MK-TOP", location: "P", product: "TOP", components: [{ product: "ASM", qty: 1 }], operations: [] },
    ],
    demand: [
      { id: "FT", kind: "forecast", location: "P", product: "TOP", date: START, qty: 100, period_days: 100 },
      { id: "FA", kind: "forecast", location: "P", product: "ASM", date: START, qty: 100, period_days: 100 },
    ],
  }));
  const fa = demandFlows(dsAsm, buildGraph(dsAsm), toDay(START), toDay(START) + 100);
  near(fa.mean.get("P\u0001ASM")!, 1, "ASM mean");
  near(fa.var.get("P\u0001ASM")!, 0.63, "ASM variance without forecast double-count");
});

// ---- EP-15: reversalTarget reused in input.ts undone and drawsToCome ----
// TO-1 (qty 10) from P -> DC. M1 transfer_out 10 reversed by M2 (reversal_of="M1", note="custom undo").
// Net moved = 0 -> reservation left = 10 (not 0 or 20!).
// Also M3 (reversal_of="MISSING", qty=3) contributes -3 -> left = 10 - (-3) = 13.
test("EP-15 input.ts uses reversalTarget for custom-note reversals in undone and drawsToCome", () => {
  const ds = base({
    locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }],
    lanes: [{ id: "L1", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 1, default: true }] }],
    receipts: [{ id: "TO-1", kind: "transfer", location: "DC", product: "FG", qty: 10, due_date: "2027-01-10", source: "L1" }],
    movements: [
      { id: "M1", type: "transfer_out", date: "2027-01-04", location: "P", product: "FG", qty: 10, reference: "TO-1" },
      { id: "M2", type: "transfer_out", date: "2027-01-04", location: "P", product: "FG", qty: 10, reference: "TO-1", reversal_of: "M1", note: "custom undo" },
    ],
  });
  const data = canonicalPlanInput(ds);
  assert.equal(data.movements[0].reference, null);
  assert.equal(data.receipts[0].reservations[0].qty, 10);

  const dsUnmatched = base({
    locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }],
    lanes: [{ id: "L1", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 1, default: true }] }],
    receipts: [{ id: "TO-2", kind: "transfer", location: "DC", product: "FG", qty: 10, due_date: "2027-01-10", source: "L1" }],
    movements: [
      { id: "M3", type: "transfer_out", date: "2027-01-04", location: "P", product: "FG", qty: 3, reference: "TO-2", reversal_of: "MISSING", note: "orphan reversal" },
    ],
  });
  assert.equal(canonicalPlanInput(dsUnmatched).receipts[0].reservations[0].qty, 13);
});

// ---- EP-16: LP rejects non-finite cost/coef, fixes negative b0 RHS sensitivity, reports iterations=0 ----
test("EP-16 LinearProgram rejects non-finite inputs, fixes negative b0 range, and sets iterations=0", () => {
  const badCost = new LinearProgram();
  assert.throws(() => badCost.var("x", Number.NaN), RangeError);
  assert.throws(() => badCost.var("x", Number.POSITIVE_INFINITY), RangeError);
  const badCoef = new LinearProgram();
  const x0 = badCoef.var("x", 1);
  assert.throws(() => badCoef.row("r", { [x0]: Number.NaN }, 0, 10), RangeError);
  assert.throws(() => badCoef.row("r", new Map([[x0, Number.NEGATIVE_INFINITY]]), 0, 10), RangeError);

  // min x s.t. -x <= -5 (i.e. x >= 5), x >= 0. Optimal x = 5, dual = -1.
  // Increasing b0 from -5 to 0 keeps dual = -1; past 0 x >= 0 dominates (dual = 0) -> rhsUp = 0 (not -0!).
  // Decreasing b0 below -5 keeps dual = -1 forever -> rhsDown = null (never 0 > -5!).
  const lp = new LinearProgram();
  lp.timeLimit = 5;
  const x = lp.var("x", 1, 0, Infinity);
  const r = lp.row("min5", { [x]: -1 }, -Infinity, -5);
  const sol = lp.solve({ rangingRowIndices: [r] });
  assert.equal(sol.status, "optimal");
  near(sol.objective, 5, "obj");
  assert.equal(sol.iterations, 0);
  assert.ok(!Object.is(sol.rhsUp[r], -0), "rhsUp must not be -0");
  assert.equal(sol.rhsUp[r], 0);
  assert.equal(sol.rhsDown[r], null);
});

// ---- EP-17: missing labor_resource does not fall back to laborResources[0]; zero-cap windows=[]; honest search metadata ----
test("EP-17 schedule reports missing labor resource, empty zero-cap windows, and honest optimizer fields", () => {
  const ds = base({
    locations: [{ id: "P1", type: "plant", calendar: "CAL" }, { id: "P2", type: "plant", calendar: "CAL" }],
    resources: [
      { id: "M1", location: "P1", kind: "machine", units: 1, finite: true, calendar: "CAL" },
      { id: "CREW-OTHER", location: "P2", kind: "labor", units: 1, finite: true, calendar: "CAL" },
      { id: "DEAD", location: "P1", kind: "machine", units: 0, finite: true, calendar: "CAL" },
    ],
    production_sources: [{
      id: "MK",
      location: "P1",
      product: "FG",
      components: [],
      operations: [{ seq: 10, resource: "M1", run_hours_per_unit: 1, labor_resource: null, labor_hours_per_unit: 1 }],
    }],
    location_products: [{ location: "P1", product: "FG", on_hand: 0 }],
    demand: [{ id: "SO1", kind: "sales_order", location: "P1", product: "FG", date: "2027-01-08", qty: 2 }],
  });
  const sched = runSchedule(ds);
  assert.equal(sched.search.stopped, "off");
  assert.ok(sched.violations.some((v) => /missing labor resource at P1/i.test(v)), `got ${JSON.stringify(sched.violations)}`);
  assert.equal(sched.labour.length, 0, "must not charge unrelated plant's crew");
  assert.deepEqual(sched.resources.find((r) => r.id === "DEAD")!.windows, []);

  const opt = runSchedule(ds, { forceOptimize: true });
  assert.equal(opt.search.stopped, "converged");
  assert.equal(opt.search.optimizer!.status, opt.search.moves_accepted > 0 ? "improved" : "no_improvement");
  assert.equal(opt.search.optimizer!.machines_changed, 0);
});

// ---- EP-18: LCM rounding multiples and ceiling floor-down ----
// lcm(4, 6) = 12. applyModifiers(13, roundings=[4, 6]) -> [24].
// max=20 -> full = floor(20/12)*12 = 12, 24 splits to [12, 12].
test("EP-18 roundingStep uses LCM across active multiples", () => {
  assert.equal(roundingStep([4, 6]), 12);
  assert.deepEqual(applyModifiers(13, { mins: [], roundings: [4, 6], maxes: [] }), [24]);
  assert.deepEqual(applyModifiers(13, { mins: [], roundings: [4, 6], maxes: [20] }), [12, 12]);
  assert.deepEqual(applyModifiers(13, { mins: [], roundings: [4, 6], maxes: [10] }), [12, 12]);
  assert.throws(() => roundingStep([1000000007, 1000000009]), RangeError);
});

// ---- EP-19: service_level <= 0 or >= 1 rejected (never NaN) ----
test("EP-19 normalInv and safetyFactor reject out-of-range service_level instead of returning NaN", () => {
  assert.throws(() => normalInv(1), RangeError);
  assert.throws(() => normalInv(0), RangeError);
  assert.throws(() => normalInv(Number.NaN), RangeError);
  assert.throws(() => safetyFactor(false, 1.0, 10, 10), RangeError);
  assert.throws(() => safetyFactor(false, 0, 10, 10), RangeError);
  assert.ok(Math.abs(normalInv(0.95) - 1.6448536) < 1e-4);
});

// ---- EP-20: hoursPerWorkdayPerUnit merges overlapping shifts and clamps breaks >= shift length ----
// 06:00-14:00 + 10:00-18:00 merged = 06:00-18:00 = 12h (not 16h).
test("EP-20 hoursPerWorkdayPerUnit merges overlapping shifts and handles break >= shift", () => {
  assert.equal(hoursPerWorkdayPerUnit({
    shifts: [
      { start: "06:00", end: "14:00", break_minutes: 0, weekdays: null },
      { start: "10:00", end: "18:00", break_minutes: 0, weekdays: null },
    ],
    shifts_per_day: 2,
    hours_per_shift: 8,
    efficiency: 1,
  }), 12);
  assert.equal(hoursPerWorkdayPerUnit({
    shifts: [{ start: "06:00", end: "14:00", break_minutes: 600, break_start: "10:00", weekdays: null }],
    shifts_per_day: 1,
    hours_per_shift: 8,
    efficiency: 1,
  }), 0);
});

// ---- EP-21: customer-specific allocation merges with general allocations in other windows ----
test("EP-21 SalesLimits merges customer-specific and non-overlapping general allocations", () => {
  const ds = canonicalPlanInput(base({
    locations: [{ id: "P", type: "plant" }, { id: "C1", type: "customer" }],
    allocations: [
      { id: "GEN-JAN", product: "FG", customers: [], start: "2027-01-01", end: "2027-02-01", qty: 100 },
      { id: "GEN-FEB", product: "FG", customers: [], start: "2027-02-01", end: "2027-03-01", qty: 100 },
      { id: "C1-JAN", product: "FG", customers: ["C1"], start: "2027-01-01", end: "2027-02-01", qty: 50 },
    ],
  }));
  const limits = new SalesLimits(ds);
  const lv = limits.of("C1", "FG");
  assert.equal(limits.room(lv, toDay("2027-01-10")), 50);
  assert.equal(limits.room(lv, toDay("2027-02-10")), 100);
});

// ---- EP-22: remove 0.1 efficiency clamp and work/2 assumption ----
// eff = 0.02, 8h/d -> 0.16 productive hours/day. 0.8 work = 5 full days (Mon Jan 4 .. Fri Jan 8, finishing 14:00 = 110h).
// eff = 3.0, 2h gap [10, 12) can do 6.0 work hours -> must NOT skip the gap!
test("EP-22 Hours and clock preserve low efficiency (<0.1) and high efficiency (>2.0)", () => {
  const dsLow = canonicalPlanInput(base({
    resources: [{ id: "SLOW", location: "P", kind: "machine", units: 1, shifts_per_day: 1, hours_per_shift: 8, efficiency: 0.02, finite: true, calendar: "CAL" }],
  }));
  const rSlow = dsLow.resourceById.get("SLOW")!;
  const hSlow = new Hours(dsLow, rSlow, 0, toDay(START));
  // Day 0..4 (Mon..Fri), shift 06-14: end of day 4 is 4 * 24 + 14 = 110.
  near(hSlow.done(6, 0.8)!, 110, "slow done hour", 1e-4);
  const clk = buildResourceClock(dsLow, { id: "SLOW", location: "P", kind: "machine", units: 1, shifts_per_day: 1, hours_per_shift: 8, efficiency: 0.02, finite: true, calendar: "CAL" } as any, toDay(START), 10, 6);
  near(clk.windows[0].rate, 0.02, "clock rate without 0.1 clamp");

  // High efficiency 3.0: book [6, 10] and [12, 14] (2h gap [10, 12) yields 6h work!).
  const dsFast = canonicalPlanInput(base({
    resources: [{ id: "FAST", location: "P", kind: "machine", units: 1, shifts_per_day: 1, hours_per_shift: 8, efficiency: 3, finite: true, calendar: "CAL" }],
  }));
  const machines = new Machines(dsFast, toDay(START), 0);
  const b1 = machines.first({ on: ["FAST"], work: 12, setup: 0, tools: [], labor: null, labor_hours: 0 }, 6, "FG", "G")!;
  near(b1.end, 10, "b1 end");
  machines.book(b1, 0, "FG", "G", "O1", []);
  const b2 = machines.first({ on: ["FAST"], work: 6, setup: 0, tools: [], labor: null, labor_hours: 0 }, 12, "FG", "G")!;
  near(b2.start, 12, "b2 start");
  machines.book(b2, 0, "FG", "G", "O2", []);
  const fitGap = machines.first({ on: ["FAST"], work: 6, setup: 0, tools: [], labor: null, labor_hours: 0 }, 6, "FG", "G")!;
  near(fitGap.start, 10, "fast gap start");
  near(fitGap.end, 12, "fast gap end");

  // Zero efficiency produces zero working hours (never loops or uses 0.1).
  const dcZero = dayCapacity({ ...rSlow, efficiency: 0 }, new WorkCalendar(dsLow.calendarById.get("CAL")), toDay(START), 6);
  assert.equal(dcZero.productiveHours, 0);
  assert.equal(new Hours(dsLow, { ...rSlow, efficiency: 0 }, 0, toDay(START)).done(6, 1), null);
});

// ---- EP-23: order_stock included consistently in start, end, avg, and holding_cost ----
// order_stock = 10 @ 100, horizon = 28d, carrying rate = 0.20, no sales order consumes it ->
// start = 1000, end = 1000, avg = 1000, holding_cost = 1000 * 0.20 * 28 / 365.
test("EP-23 order_stock valuation is consistent across start, end, avg, and holding_cost", () => {
  const plan = runPlan(base({
    settings: { horizon_days: 28, wacc: 0.12, holding_spread: 0.08 },
    products: [{ id: "FG", type: "FG", standard_cost: 100 }],
    location_products: [{ location: "P", product: "FG", on_hand: 0, order_stock: [{ order: "SO-HOLD", qty: 10 }] }],
  }));
  near(plan.kpis.inventory_value_start, 1000, "start");
  near(plan.kpis.inventory_value_end, 1000, "end");
  near(plan.kpis.inventory_value_avg, 1000, "avg");
  near(plan.kpis.holding_cost, (1000 * 0.2 * 28) / 365, "holding_cost");
});

// ---- EP-25: crews.from returning end=Infinity skips gap instead of scanning 7,300 days ----
test("EP-25 Machines.first skips gap where crew hits next.run (end=Infinity) promptly", () => {
  const ds = canonicalPlanInput(base({
    resources: [
      { id: "M1", location: "P", kind: "machine", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true, calendar: "CAL" },
      { id: "L1", location: "P", kind: "labor", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true, calendar: "CAL" },
    ],
  }));
  const machines = new Machines(ds, toDay(START), 0);
  const job = { on: ["M1"], work: 4, setup: 0, tools: [], labor: "L1", labor_hours: 4 };
  // Book [8, 12] so only 2h gap [6, 8) exists before it, forcing crews.from to hit until=8 with end=Infinity if attempted.
  const block = machines.first(job, 8, "FG", "G")!;
  machines.book(block, 0, "FG", "G", "O1", []);
  const slot = machines.first(job, 6, "FG", "G")!;
  assert.ok(Number.isFinite(slot.end), `expected finite slot end, got ${slot.end}`);
  assert.ok(slot.start >= 12 - 1e-6, `expected slot after block at 12, got ${slot.start}`);
});

// ---- EP-26: past-due load on zero-capacity bucket produces finite utilization (no Infinity/JSON null) ----
test("EP-26 zero-capacity bucket with past-due load keeps utilization finite and emits CAPACITY_OVERLOAD", () => {
  const plan = runPlan(base({
    resources: [{ id: "ZERO", location: "P", kind: "machine", units: 0, finite: true, calendar: "CAL" }],
    production_sources: [{
      id: "MK",
      location: "P",
      product: "FG",
      components: [],
      fixed_lead_time_workdays: 1,
      operations: [{ seq: 10, resource: "ZERO", run_hours_per_unit: 2 }],
    }],
    demand: [{ id: "SO1", kind: "sales_order", location: "P", product: "FG", date: START, qty: 5 }],
  }));
  const res = plan.resources.find((r) => r.resource === "ZERO")!;
  assert.ok(res.buckets.every((b) => Number.isFinite(b.utilization)));
  assert.ok(Number.isFinite(plan.kpis.max_utilization));
  assert.ok(plan.exceptions.some((e) => e.code === "CAPACITY_OVERLOAD"));
});

// ---- EP-28: dynamicWindow with zero-qty demand row produces no NaN ----
test("EP-28 dynamic lot sizing (PPB) handles zero-qty demand in a later bucket without NaN", () => {
  const plan = runPlan(base({
    location_products: [{ location: "P", product: "FG", on_hand: 0, lot_sizing: { policy: "PPB", ordering_cost: 500 } }],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [], operations: [], fixed_lead_time_workdays: 1 }],
    demand: [
      { id: "D1", kind: "forecast", location: "P", product: "FG", date: "2027-01-04", qty: 10, period_days: 1 },
      { id: "D2", kind: "forecast", location: "P", product: "FG", date: "2027-01-11", qty: 0, period_days: 1 },
      { id: "D3", kind: "forecast", location: "P", product: "FG", date: "2027-01-18", qty: 10, period_days: 1 },
    ],
  }));
  assert.ok(plan.orders.every((o) => Number.isFinite(o.qty)));
  assert.ok(Number.isFinite(plan.kpis.total_cost));
});

// ---- EP-31: ddbuffer ignores stale fixed_qty when policy != FIXED; frozenDays uses < frozenDays ----
test("EP-31 ddbuffer ignores stale fixed_qty for non-FIXED policy and frozenDays uses strict <", () => {
  const data = canonicalPlanInput(base({
    products: [{ id: "FG", type: "FG", standard_cost: 10 }],
    location_products: [{
      location: "P",
      product: "FG",
      on_hand: 0,
      mrp_type: "ddmrp",
      ddmrp_buffer: true,
      lot_sizing: { policy: "L4L", fixed_qty: 999, min_qty: 10 },
    }],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [], operations: [], fixed_lead_time_workdays: 2 }],
    demand: [{ id: "F1", kind: "forecast", location: "P", product: "FG", date: START, qty: 28, period_days: 28 }],
  }));
  const bufs = sizeAll(data, buildGraph(data), demandFlows(data, buildGraph(data), toDay(START), toDay(START) + 28), new Set(["P\u0001FG"]));
  const b = bufs.get("P\u0001FG")!;
  assert.ok(b.green < 900, `stale fixed_qty leaked into green zone: ${b.green}`);

  const dsFrozen = base({
    resources: [{ id: "M1", location: "P", kind: "machine", units: 1, finite: true, calendar: "CAL" }],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [], operations: [{ seq: 10, resource: "M1", run_hours_per_unit: 1 }] }],
    receipts: [
      { id: "WO-D1", kind: "production", location: "P", product: "FG", qty: 2, start_date: "2027-01-05", due_date: "2027-01-05", source: "MK" },
      { id: "WO-D2", kind: "production", location: "P", product: "FG", qty: 2, start_date: "2027-01-06", due_date: "2027-01-06", source: "MK" },
    ],
  });
  const clocks = new Map([["M1", buildResourceClock(canonicalPlanInput(dsFrozen), dsFrozen.resources![0], toDay(START), 28, 6)]]);
  const { specs } = buildOrderSpecs(dsFrozen, START, 6, 2, clocks);
  assert.equal(specs.find((s) => s.id === "WO-D1")!.frozen, true);
  assert.equal(specs.find((s) => s.id === "WO-D2")!.frozen, false);
});

// ---- Invariants: placement smoke, determinism, zero non-finite, conservation of mass ----
test("Plan determinism, zero non-finite outputs, conservation of mass, and placeStock", () => {
  const ds = base({
    settings: { horizon_days: 28, default_lot_policy: "POQ", default_lot_periods: 1 },
    products: [{ id: "FG", type: "FG", standard_cost: 50 }, { id: "RM", type: "RM", standard_cost: 10 }],
    location_products: [
      { location: "P", product: "FG", on_hand: 20 },
      { location: "P", product: "RM", on_hand: 30 },
    ],
    production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 2 }], operations: [], fixed_lead_time_workdays: 1 }],
    purchasing_sources: [{ id: "BUY", supplier: "S1", location: "P", product: "RM", price: 10, lead_time_days: 2 }],
    demand: [{ id: "SO1", kind: "sales_order", location: "P", product: "FG", date: "2027-01-18", qty: 50 }],
  });
  const p1 = runPlan(ds);
  const p2 = runPlan(ds);
  assert.deepEqual(p1, p2);
  // Conservation of mass per node: on_hand + sum(rec + plan_rec) - sum(gross_ind + gross_dep + exp) === end POH.
  for (const n of p1.nodes) {
    const rec = n.buckets.reduce((s, b) => s + b.scheduled_receipts + b.planned_receipts, 0);
    const out = n.buckets.reduce((s, b) => s + b.gross_independent + b.gross_dependent + b.expiring, 0);
    near(n.on_hand + rec - out, n.buckets.at(-1)!.projected_on_hand, `mass conservation ${n.location}/${n.product}`);
  }
  const serialized = JSON.stringify(p1);
  assert.ok(!serialized.includes("NaN") && !serialized.includes("Infinity"));

  const stages: Stage[] = [
    { id: "RM", leadTime: 3, upstream: [], maxService: null, noStock: false, holding: (t) => 2 * Math.sqrt(t) },
    { id: "FG", leadTime: 2, upstream: ["RM"], maxService: 0, noStock: false, holding: (t) => 5 * Math.sqrt(t) },
  ];
  const pl = placeStock(stages, 5);
  assert.equal(pl.status, "optimal");
  assert.equal(pl.net.get("FG")! + pl.service.get("FG")!, pl.inbound.get("FG")! + 2);
});
