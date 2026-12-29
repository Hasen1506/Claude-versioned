// Hand-worked anti-regression tests for audit defects EP-1, EP-2, EP-3, EP-4, EP-6, EP-7, EP-8, and EP-24.
// Every expected value is computed by hand in the comment above the case (never copied from engine output).
// Calendar anchor: 2027-01-04 is a Monday.
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalPlanInput } from "../../server/engine/plan/input.ts";
import { planData } from "../../server/engine/plan/mrp.ts";
import { toDay } from "../../server/engine/plan/time.ts";
import { AtpSeries } from "../../server/engine/promise/atp.ts";
import { blank, Promiser } from "../../server/engine/promise/engine.ts";
import { checkLines, runBop, runEntry } from "../../server/engine/promise/run.ts";
import { base, buy, dem, lp, res } from "./fixtures.ts";

// ---- EP-1a: ctpMake must deduct component stock across sibling sub-assemblies inside one call.
// 10 A need 10 S1 + 10 S2. Each S1/S2 needs 1 RM (total 20 RM).
// RM has 10 on hand (2027-01-04) and a 10-day buy LT (2027-01-04 + 10 = 2027-01-14).
// S1 claims the 10 RM on hand (day 0); S2 sees 0 RM left and must buy RM (day 10 = 2027-01-14).
// Therefore A cannot be promised before 2027-01-14 (before fix, both S1 and S2 claimed the same 10 RM -> 2027-01-04).
test("EP-1a ctpMake sibling sub-assemblies cannot double-claim shared RM stock", () => {
  const ds = base({
    products: [
      { id: "A", type: "FG", price: 100 },
      { id: "S1", type: "SFG", price: 40 },
      { id: "S2", type: "SFG", price: 40 },
      { id: "RM", type: "RM", price: 10 },
    ],
    location_products: [
      lp({ product: "A", on_hand: 0 }),
      lp({ product: "S1", on_hand: 0 }),
      lp({ product: "S2", on_hand: 0 }),
      lp({ product: "RM", on_hand: 10 }),
    ],
    purchasing_sources: [buy({ id: "BUY-RM", product: "RM", lead_time_days: 10, price: 10 })],
    production_sources: [
      {
        id: "MK-A", location: "P", product: "A",
        components: [{ product: "S1", qty: 1 }, { product: "S2", qty: 1 }],
        operations: [],
      },
      { id: "MK-S1", location: "P", product: "S1", components: [{ product: "RM", qty: 1 }], operations: [] },
      { id: "MK-S2", location: "P", product: "S2", components: [{ product: "RM", qty: 1 }], operations: [] },
    ],
  });
  const r = checkLines(ds, [dem(10, "2027-01-04", { id: "CHK-1", product: "A" })]);
  assert.ok(r.ok);
  assert.equal(r.checked!.confirmed, 10);
  assert.equal(r.checked!.lines.at(-1)!.date, "2027-01-14");
  const buySteps = r.checked!.ctp.filter((st) => st.kind === "buy" && st.product === "RM");
  assert.equal(buySteps.length, 1, "second sub-assembly must trigger a RM purchase step");
  assert.equal(buySteps[0].end, "2027-01-14");
});

// ---- EP-1b: ctpMake must deduct finite machine hours across sibling operations inside one call.
// M1 has 1 unit * 1 shift * 8 h/day = 8 h/day starting Mon 2027-01-04.
// 3 sequential ops each need 6 h setup (total 18 h):
//   Day 0 (Jan 4, 8h): op1 takes 6h (2h left), op2 takes 2h (0h left).
//   Day 1 (Jan 5, 8h): op2 takes 4h (4h left), op3 takes 4h (0h left).
//   Day 2 (Jan 6, 8h): op3 takes 2h (6h left) -> best.last = 2 -> exclusive end 2027-01-07.
// With direct pickup and 0 GR/after-margin, finishedOn() returns the inclusive last-hour day = 2027-01-06.
// (Before fix, all 3 ops double-claimed day 0 -> 2027-01-05.)
test("EP-1b ctpMake sibling ops cannot double-claim finite machine hours", () => {
  const ds = base({
    resources: [res({ id: "M1", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true })],
    location_products: [lp({ product: "FG", on_hand: 0 })],
    production_sources: [{
      id: "MK-FG", location: "P", product: "FG", components: [],
      operations: [
        { seq: 10, resource: "M1", setup_hours: 6, run_hours_per_unit: 0 },
        { seq: 20, resource: "M1", setup_hours: 6, run_hours_per_unit: 0 },
        { seq: 30, resource: "M1", setup_hours: 6, run_hours_per_unit: 0 },
      ],
    }],
  });
  const r = checkLines(ds, [dem(1, "2027-01-04", { id: "CHK-CAP", product: "FG" })]);
  assert.ok(r.ok);
  assert.equal(r.checked!.confirmed, 1);
  assert.equal(r.checked!.lines.at(-1)!.date, "2027-01-06");
  const capSteps = r.checked!.ctp.filter((st) => st.kind === "capacity");
  assert.equal(capSteps.length, 3);
  assert.equal(capSteps[0].end, "2027-01-05");
  assert.equal(capSteps[1].end, "2027-01-06");
  assert.equal(capSteps[2].start, "2027-01-05");
  assert.equal(capSteps[2].end, "2027-01-07");
});

// ---- EP-1c: ctpMake must also deduct finite crew/tool hours across sibling operations.
// M1 is infinite; tool T1 has 8 h/day finite. 3 ops * 6 h = 18 h -> exclusive end 2027-01-07, direct pickup 2027-01-06.
// Likewise with finite labor resource L1 (8 h/day), 10 units * 0.6 h/unit = 6 h/op * 3 = 18 h -> 2027-01-06.
test("EP-1c ctpMake deducts finite tool and crew hours across sibling ops", () => {
  const dsTool = base({
    resources: [
      res({ id: "M1", finite: false }),
      res({ id: "T1", kind: "tool", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true }),
    ],
    location_products: [lp({ product: "FG", on_hand: 0 })],
    production_sources: [{
      id: "MK-FG", location: "P", product: "FG", components: [],
      operations: [
        { seq: 10, resource: "M1", setup_hours: 6, run_hours_per_unit: 0, tools: ["T1"] },
        { seq: 20, resource: "M1", setup_hours: 6, run_hours_per_unit: 0, tools: ["T1"] },
        { seq: 30, resource: "M1", setup_hours: 6, run_hours_per_unit: 0, tools: ["T1"] },
      ],
    }],
  });
  const rt = checkLines(dsTool, [dem(1, "2027-01-04", { id: "CHK-TOOL", product: "FG" })]);
  assert.ok(rt.ok);
  assert.equal(rt.checked!.lines.at(-1)!.date, "2027-01-06");
  assert.equal(rt.checked!.ctp.filter((st) => st.kind === "capacity")[2].end, "2027-01-07");

  const dsCrew = base({
    resources: [
      res({ id: "M1", finite: false }),
      res({ id: "L1", kind: "labor", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true }),
    ],
    location_products: [lp({ product: "FG", on_hand: 0 })],
    production_sources: [{
      id: "MK-FG", location: "P", product: "FG", components: [],
      operations: [
        { seq: 10, resource: "M1", setup_hours: 0, run_hours_per_unit: 0.6, labor_resource: "L1", labor_hours_per_unit: 0.6 },
        { seq: 20, resource: "M1", setup_hours: 0, run_hours_per_unit: 0.6, labor_resource: "L1", labor_hours_per_unit: 0.6 },
        { seq: 30, resource: "M1", setup_hours: 0, run_hours_per_unit: 0.6, labor_resource: "L1", labor_hours_per_unit: 0.6 },
      ],
    }],
  });
  const rc = checkLines(dsCrew, [dem(10, "2027-01-04", { id: "CHK-CREW", product: "FG" })]);
  assert.ok(rc.ok);
  assert.equal(rc.checked!.lines.at(-1)!.date, "2027-01-06");
  assert.equal(rc.checked!.ctp.filter((st) => st.kind === "capacity")[2].end, "2027-01-07");
});

// ---- EP-2: bop() must snapshot after heldFor() populates this.held, and restore() must roll back hs.outflow.
// Shared on_hand = 10. SO1 (priority 5, outside win segment) has 10 held order_stock + confirmation of 10.
// SO2 (priority 1, win segment) asks for 15 with prior confirmation of 10; shared supply only has 10 -> win fails.
// Pass 1: keep(SO1) draws 10 from order_stock; SO2 fails win -> restore(snapshot) rolls back hs.outflow AND shared.
// Pass 2: keep(SO1) draws 10 from order_stock again; keep(SO2) draws 10 from shared (10 - 10 = 0).
// Therefore shared cumulative[0] === 0, available[0] === 0, shortage_qty === 0.
// (Before fix, hs.outflow stayed at 10 on pass 2 so SO1 drew 10 from shared too -> cumulative[0] === -10, shortage_qty === 10.)
test("EP-2 bop snapshot/restore preserves held order_stock pool across failing win group", () => {
  const ds = base({
    location_products: [lp({ on_hand: 10, order_stock: [{ order: "SO1", qty: 10 }] })],
    demand: [
      dem(10, "2027-01-04", { id: "SO1", priority: 5 }),
      dem(15, "2027-01-04", { id: "SO2", priority: 1 }),
    ],
    confirmations: [
      { order: "SO1", ship_from: "P", ship_date: "2027-01-04", date: "2027-01-04", qty: 10, method: "atp" },
      { order: "SO2", ship_from: "P", ship_date: "2027-01-04", date: "2027-01-04", qty: 10, method: "atp" },
    ],
    promising: {
      ctp: false,
      confirm_beyond_rlt: false,
      bop_segments: [{ name: "Key", priorities: [1], strategy: "win", sort: "priority_date" }],
    },
  });
  const r = runBop(ds);
  assert.ok(r.ok);
  const so1 = r.orders.find((o) => o.order === "SO1")!;
  const so2 = r.orders.find((o) => o.order === "SO2")!;
  assert.equal(so1.confirmed, 10);
  assert.equal(so2.confirmed, 10);
  const node = r.nodes.find((n) => n.location === "P" && n.product === "FG")!;
  assert.equal(node.cumulative[0], 0);
  assert.equal(node.available[0], 0);
  assert.equal(node.shortage_qty, 0);
  // Invariant: total_confirmed (20) <= total_supply (10 shared + 10 held = 20).
  assert.ok(r.kpis.confirmed_qty <= 20 + 1e-6);
});

// ---- EP-3: qualityStock() must NOT double-count data.inspection (open quality_lots) and quality movements.
// on_hand = 100, open quality_lot = 30, quality movement dated 2027-01-01 (< planning_start 2027-01-04) = 30.
//   quality_in_planning=true,  quality_in_promise=false -> 100 - 30 = 70 (NOT 40)
//   quality_in_planning=false, quality_in_promise=true  ->  70 + 30 = 100 (NOT 130)
//   quality_in_planning=true,  quality_in_promise=true  -> 100
//   quality_in_planning=false, quality_in_promise=false ->  70
// Also: on_hand = 20, open quality_lot = 30 (false/true) -> capped at 20 (NOT 30).
test("EP-3 qualityStock deduplicates open quality_lots against quality movements", () => {
  const make = (inPlan: boolean, inPromise: boolean, onHand = 100) => base({
    location_products: [lp({ on_hand: onHand })],
    quality_lots: [{ id: "QM-1", location: "P", product: "FG", lot_qty: 30, remaining_qty: 30, status: "open" }],
    movements: [{ id: "GM-1", date: "2027-01-01", type: "receipt", location: "P", product: "FG", qty: 30, stock_type: "quality" }],
    demand: [dem(150, "2027-01-04", { id: "SO1" })],
    execution: { quality_in_planning: inPlan },
    promising: { quality_in_promise: inPromise, ctp: false, confirm_beyond_rlt: false },
  });

  for (const [inPlan, inPromise, expected] of [
    [true, false, 70],
    [false, true, 100],
    [true, true, 100],
    [false, false, 70],
  ] as const) {
    const r = runEntry(make(inPlan, inPromise));
    assert.ok(r.ok);
    const node = r.nodes.find((n) => n.location === "P" && n.product === "FG")!;
    assert.equal(node.on_hand, expected, `flags ${inPlan}/${inPromise} on_hand`);
    assert.equal(r.orders[0].confirmed, expected, `flags ${inPlan}/${inPromise} confirmed`);
    assert.ok(r.kpis.confirmed_qty <= 100 + 1e-6);
  }

  // Oversized quality lot capped at raw on_hand - blocked_qty (20).
  const capped = runEntry(make(false, true, 20));
  assert.equal(capped.orders[0].confirmed, 20);
  assert.ok(capped.kpis.confirmed_qty <= 20 + 1e-6);
});

// ---- EP-4: release() must refund cancelled shared-supply lines to shared supply, never to held.
// SO1 (qty 15, req 2027-01-04, prio 1) has 5 held order_stock; PO1 brings 10 shared on 2027-01-12 (late).
// SO2 (qty 10, req 2027-01-04, prio 5) competes for shared supply.
// promiseAll() gives SO1 5 held + 10 late shared PO1; sooner(SO1) releases the 10 shared line.
// With fix: all 10 return to shared supply -> afterDate(SO1) re-claims all 10 -> SO1 = 15, SO2 = 0.
// (Before fix: 5 vanished into hs -> SO1 = 10, SO2 = 0.)
test("EP-4 release refunds late shared PO line strictly to shared supply pool", () => {
  const ds = base({
    location_products: [lp({ on_hand: 0, order_stock: [{ order: "SO1", qty: 5 }] })],
    receipts: [{ id: "PO1", kind: "purchase", location: "P", product: "FG", qty: 10, due_date: "2027-01-12" }],
    demand: [
      dem(15, "2027-01-04", { id: "SO1", priority: 1 }),
      dem(10, "2027-01-04", { id: "SO2", priority: 5 }),
    ],
    promising: { ctp: false, confirm_beyond_rlt: false },
  });
  const r = runEntry(ds);
  assert.ok(r.ok);
  const so1 = r.orders.find((o) => o.order === "SO1")!;
  const so2 = r.orders.find((o) => o.order === "SO2")!;
  assert.equal(so1.confirmed, 15);
  assert.equal(so2.confirmed, 0);
  // Invariant: total_confirmed (15) <= total_supply (5 held + 10 PO1 = 15).
  assert.ok(r.kpis.confirmed_qty <= 15 + 1e-6);
});

// ---- EP-6: expired order_stock and expired r.sales_order receipts must never be promised.
// planning_start = 2027-01-10. Batch B1 expired 2027-01-08 (< 2027-01-10) -> confirmed = 0.
// Also batch B2 expires 2027-01-11; shipped on 2-day lane leaving 2027-01-10 arrives 2027-01-12 -> confirmed = 0.
test("EP-6 expired held order_stock and held receipts are never promised", () => {
  const dsOrderStock = base({
    settings: { planning_start: "2027-01-10", horizon_days: 28 },
    products: [{ id: "FG", type: "FG", price: 100, batches: true, shelf_life_days: 30 }],
    location_products: [lp({ on_hand: 0, order_stock: [{ order: "SO1", qty: 10 }] })],
    batches: [{ id: "B1", product: "FG", made_on: "2026-12-09", expires_on: "2027-01-08" }],
    movements: [{
      id: "GM-1", date: "2026-12-09", type: "receipt", location: "P", product: "FG",
      qty: 10, batch: "B1", sales_order: "SO1", stock_type: "unrestricted",
    }],
    demand: [dem(10, "2027-01-10", { id: "SO1" })],
    promising: { ctp: false, confirm_beyond_rlt: false },
  });
  const r1 = runEntry(dsOrderStock);
  assert.ok(r1.ok);
  assert.equal(r1.orders[0].confirmed, 0);

  // Held transfer receipt carrying expired batch B1.
  const dsReceipt = base({
    settings: { planning_start: "2027-01-10", horizon_days: 28 },
    products: [{ id: "FG", type: "FG", price: 100, batches: true, shelf_life_days: 30 }],
    location_products: [lp({ on_hand: 0 }), lp({ location: "DC", on_hand: 0 })],
    batches: [{ id: "B1", product: "FG", made_on: "2026-12-09", expires_on: "2027-01-08" }],
    receipts: [{ id: "TO-1", kind: "transfer", location: "P", product: "FG", qty: 10, due_date: "2027-01-10", sales_order: "SO1", source: "DC-P" }],
    movements: [{
      id: "GM-1", date: "2027-01-08", type: "transfer_out", location: "DC", product: "FG",
      qty: 10, batch: "B1", reference: "TO-1",
    }],
    demand: [dem(10, "2027-01-10", { id: "SO1" })],
    promising: { ctp: false, confirm_beyond_rlt: false },
  });
  const r2 = runEntry(dsReceipt);
  assert.ok(r2.ok);
  assert.equal(r2.orders[0].confirmed, 0);

  // Held order_stock expiring during transit (good until Jan 11, leaves Jan 10, arrives Jan 12).
  const dsTransit = base({
    settings: { planning_start: "2027-01-10", horizon_days: 28 },
    products: [{ id: "FG", type: "FG", price: 100, batches: true, shelf_life_days: 30 }],
    location_products: [lp({ on_hand: 0, order_stock: [{ order: "SO1", qty: 10 }] })],
    lanes: [{ id: "P-C", origin: "P", destination: "C", products: ["FG"], modes: [{ mode: "truck", transit_days: 2 }] }],
    batches: [{ id: "B2", product: "FG", made_on: "2026-12-12", expires_on: "2027-01-11" }],
    movements: [{
      id: "GM-1", date: "2026-12-12", type: "receipt", location: "P", product: "FG",
      qty: 10, batch: "B2", sales_order: "SO1", stock_type: "unrestricted",
    }],
    demand: [dem(10, "2027-01-12", { id: "SO1", location: "C" })],
    promising: { ctp: false, confirm_beyond_rlt: false },
  });
  const r3 = runEntry(dsTransit);
  assert.ok(r3.ok);
  assert.equal(r3.orders[0].confirmed, 0);
});

// ---- EP-7: AtpSeries.snapshot()/restore() must deep-copy and restore lots and during.
// Initial: 10 non-expiring morning stock. Snapshot.
// Mutate: addIn(0, 5, 2, true) -> expires=true, during[0]=5, lot expiring day 2.
// Restore: expires must return to false, leaving(0,0)=10, cum()[0]=10; after addOut(0, 8), available(0)=2.
test("EP-7 AtpSeries snapshot/restore deep-copies lots and during", () => {
  const s = new AtpSeries(30);
  s.addIn(0, 10);
  const snap = s.snapshot();
  s.addIn(0, 5, 2, true);
  assert.equal(s.expires, true);
  s.restore(snap);
  assert.equal(s.expires, false);
  assert.equal(s.cum()[0], 10);
  assert.equal(s.leaving(0, 0), 10);
  s.addOut(0, 8);
  assert.equal(s.available(0), 2);
  // Restoring the same snapshot a second time must still yield identical clean state.
  s.restore(snap);
  assert.equal(s.expires, false);
  assert.equal(s.available(0), 10);
  assert.equal(s.leaving(0, 0), 10);
});

// ---- EP-8: AtpSeries.leaving(day, keep) must filter morning lots against keep horizon.
// Morning: 5 expiring day 10. During: 10 expiring day 25.
// keep=15: available(0,15)=10 (from during lot), but morning stock expires day 10 < 15 -> leaving(0,15)=0.
// keep=10: morning stock expires day 10 >= 10 -> leaving(0,10)=5.
// Add 4 morning expiring day 30: keep=15 -> leaving(0,15)=4.
// With non-expiring during=10 and morning=5 (exp day 10): keep=15 -> leaving(0,15)=0.
test("EP-8 AtpSeries leaving filters morning lots against keep horizon", () => {
  const s = new AtpSeries(30);
  s.addIn(0, 5, 10, false);
  s.addIn(0, 10, 25, true);
  assert.equal(s.available(0, 15), 10);
  assert.equal(s.leaving(0, 15), 0);
  assert.equal(s.leaving(0, 10), 5);

  const sMixed = new AtpSeries(30);
  sMixed.addIn(0, 5, 10, false);
  sMixed.addIn(0, 4, 30, false);
  sMixed.addIn(0, 10, 25, true);
  assert.equal(sMixed.leaving(0, 15), 4);

  const sNonExpDuring = new AtpSeries(30);
  sNonExpDuring.addIn(0, 5, 10, false);
  sNonExpDuring.addIn(0, 10, null, true);
  assert.equal(sNonExpDuring.leaving(0, 15), 0);
});

// ---- EP-24: sooner() must compare ship date (not delivery date) against allocation reject cutoff `until`.
// Lane P->C transit = 3 days. Allocation window [2027-01-04, 2027-01-07) (qty 10, fallback="reject", until=2027-01-07).
// PO1 = 10 arrives at P on 2027-01-06 (ship 2027-01-06 < until 2027-01-07 -> delivers 2027-01-09).
// Requested delivery for SO1 is 2027-01-08 (ship 2027-01-05, before PO1 arrives).
// When sooner() checks on=2027-01-09 (ship=2027-01-06 < 2027-01-07), it must claim PO1 and deliver 2027-01-09,
// instead of cutting off the loop at on=2027-01-09 >= 2027-01-07 and letting asPlanned push it to 2027-01-10.
test("EP-24 sooner compares ship date against allocation reject cutoff when transit > 0", () => {
  const ds = base({
    location_products: [lp({ on_hand: 0, strategy: "MTS" })],
    lanes: [{ id: "P-C", origin: "P", destination: "C", products: ["FG"], modes: [{ mode: "truck", transit_days: 3 }] }],
    allocations: [{
      id: "A1", product: "FG", customers: ["C"],
      start: "2027-01-04", end: "2027-01-07", qty: 10, fallback: "reject", carry_forward: false,
    }],
    receipts: [
      { id: "PO1", kind: "purchase", location: "P", product: "FG", qty: 10, due_date: "2027-01-06" },
      { id: "PO2", kind: "purchase", location: "P", product: "FG", qty: 10, due_date: "2027-01-09" },
    ],
    demand: [
      { kind: "forecast", location: "P", product: "FG", qty: 10, date: "2027-01-06", id: "FC-1" },
      dem(10, "2027-01-08", { id: "SO1", location: "C" }),
    ],
    promising: { ctp: false, confirm_beyond_rlt: false },
  });
  const r = runEntry(ds);
  assert.ok(r.ok);
  const so1 = r.orders.find((o) => o.order === "SO1")!;
  assert.equal(so1.confirmed, 10);
  assert.equal(so1.lines[0].ship_date, "2027-01-06");
  assert.equal(so1.lines[0].date, "2027-01-09");
  assert.ok(r.kpis.confirmed_qty <= 20 + 1e-6);

  // Direct sooner() cutoff check: with plan delayed to 2027-01-10, old `on < until` (2027-01-09 < 2027-01-07)
  // exited early and fell into afterDate()+asPlanned(), pushing delivery to 2027-01-10; fixed code returns 2027-01-09.
  const data = canonicalPlanInput(ds);
  const P = new Promiser(ds, data, planData(data));
  const d = {
    id: "SO1", location: "C", product: "FG", date: toDay("2027-01-08"), qty: 10,
    kind: "sales_order" as const, priority: 5, complete_delivery: false, price: null, order: null,
  };
  const lateLine = { ship_from: "P", ship_date: "2027-01-06", date: "2027-01-10", qty: 10, method: "atp" as const, on_time: false, goods_issue: null };
  const resObj = blank("SO1", d, [lateLine]);
  P.seriesFor("P\u0001FG").addOut(P.day(toDay("2027-01-06")), 10, 0, true);
  P.limits.use(P.allocations(d), toDay("2027-01-06"), 10);
  (P as any).linePool.set(lateLine, { key: "SO1", held: 0 });
  (P as any).sooner(d, resObj, 0, [[toDay("2027-01-10"), 10]], []);
  assert.equal(resObj.lines.length, 1);
  assert.equal(resObj.lines[0].ship_date, "2027-01-06");
  assert.equal(resObj.lines[0].date, "2027-01-09");
});

// ---- Invariant: Promiser.snapshot() / restore() restores series, held, free, limits, and promised identically.
test("Promiser snapshot/restore exact state equality", () => {
  const ds = base({
    location_products: [lp({ on_hand: 10, order_stock: [{ order: "SO1", qty: 5 }] })],
    resources: [res({ id: "M1", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true })],
    production_sources: [{
      id: "MK", location: "P", product: "FG", components: [],
      operations: [{ seq: 10, resource: "M1", setup_hours: 4, run_hours_per_unit: 0 }],
    }],
    allocations: [{
      id: "A1", product: "FG", customers: [], start: "2027-01-04", end: "2027-01-10",
      qty: 10, fallback: "next_period", carry_forward: false,
    }],
    demand: [dem(12, "2027-01-04", { id: "SO1" })],
  });
  const data = canonicalPlanInput(ds);
  const P = new Promiser(ds, data, planData(data));
  const before = P.snapshot();
  const res1 = P.check({
    id: "SO1", location: "P", product: "FG", date: data.settings.planning_start,
    qty: 12, kind: "sales_order", priority: 1, complete_delivery: false, price: null, order: null,
  }, "SO1");
  assert.equal(res1.confirmed, 12);
  P.restore(before);
  assert.deepEqual(P.snapshot(), before);
  const res2 = P.check({
    id: "SO1", location: "P", product: "FG", date: data.settings.planning_start,
    qty: 12, kind: "sales_order", priority: 1, complete_delivery: false, price: null, order: null,
  }, "SO1");
  assert.deepEqual(res2, res1);
});
