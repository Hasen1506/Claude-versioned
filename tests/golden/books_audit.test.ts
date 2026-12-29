// Hand-worked regression tests for Wave 2 (books, capital, inventory, execution, ops).
// Every expected value is derived arithmetically in the comment above each test.
import assert from "node:assert/strict";
import test from "node:test";
import { capitalAt, countBack, invoiceTotal } from "../../server/engine/capital.ts";
import { dropShipView } from "../../server/engine/dropship.ts";
import { postActual, reversedMoves, rollForward } from "../../server/engine/execution.ts";
import { runIntercompanyEngine } from "../../server/engine/intercompany.ts";
import { runInventory } from "../../server/engine/inventory.ts";
import { runInventoryPolicy } from "../../server/engine/inventoryPolicy.ts";
import { JOBWORK } from "../../server/engine/jobwork.ts";
import { balances, measuredYields } from "../../server/engine/journal.ts";
import { costToServe } from "../../server/engine/ledger.ts";
import { computePlanBundle } from "../../server/engine/core.ts";
import { buildPickList, executeWarehouseAction, proposeRefill, runValuationEngine, runWarehouseEngine } from "../../server/engine/operations.ts";
import { deliveredOn, salesOrder } from "../../server/engine/orders.ts";
import { agreedPrice, cameIn, rateKnown, receivedCost, releaseProblem } from "../../server/engine/purchases.ts";
import { buildQmView, createQmLot, recordQmDecision } from "../../server/engine/quality.ts";
import { settleRework } from "../../server/engine/rework.ts";
import { ACCOUNT, stockLedger } from "../../server/engine/stockbooks.ts";
import { dayIn, dayNow, r3, readFrom, serialsOut, takeOut } from "../../server/engine/stocklots.ts";
import { unitValueOf } from "../../server/engine/unitvalue.ts";
import { configureVariant } from "../../server/engine/variants.ts";
import { countDocument } from "../../server/engine/counting.ts";
import { normalInv } from "../../server/engine/plan/stats.ts";
import { nodeKey } from "../../server/engine/plan/model.ts";
import { base, buy, dem, lp, res, route, std } from "./fixtures.ts";

const r2 = (n: number) => Math.round(n * 100) / 100;

// ---- ED-3: capitalAt status polarity (0) and forward roll (asOf > planning_start) ----
test("ED-3: capitalAt ignores status moves and rolls forward when asOf > planning_start", () => {
  // On hand at planning_start 2027-01-10 is 10 units worth 100 each = 1000.
  // Status move on 2027-01-05 (qty 5) changes stock by 0 -> stockNow on 2027-01-01 = 1000.
  // Receipt on 2027-01-15 (qty 10) moves stock forward -> stockNow on 2027-01-25 = (10 + 10) * 100 = 2000.
  const ds = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    location_products: [lp({ on_hand: 10, unit_cost: 100 })],
    movements: [
      { id: "M1", date: "2027-01-05", type: "status", location: "P", product: "FG", qty: 5 },
      { id: "M2", date: "2027-01-15", type: "receipt", location: "P", product: "FG", qty: 10 },
    ],
  });
  const k = nodeKey("P", "FG");
  const unitVal = new Map([[k, 100]]);
  const onHand = new Map([[k, 10]]);
  assert.equal(capitalAt(ds, unitVal, onHand, "2027-01-01", 28).stockNow, 1000);
  assert.equal(capitalAt(ds, unitVal, onHand, "2027-01-25", 28).stockNow, 2000);
});

// ---- ED-4: capitalAt FX conversion and selling.ts-consistent invoice rounding ----
test("ED-4: capitalAt converts foreign AR via bookedRate and rounds invoiceTotal like selling.ts", () => {
  // Invoice I1: USD 100 @ fx_rate 80 -> 8000 INR.
  // Invoice I2: INR 3 * 10.03 = 30.09 net; 18% GST = round(30.09 * 0.18) = round(5.4162) = 5.42; total = 35.51.
  // Total owedByCustomers = 8000 + 35.51 = 8035.51.
  const inv2: any = {
    id: "I2", kind: "invoice", customer: "C", date: "2027-01-02", due_date: "2027-02-01", cancelled: false,
    lines: [{ product: "FG", qty: 3, price: 10.03, tax_rate: 0.18 }], payments: [],
  };
  assert.equal(invoiceTotal(inv2, "INR"), 35.51);
  const ds = std({
    settings: { planning_start: "2027-01-10", currency: "INR", fx_rates: { USD: 85 } },
    invoices: [
      {
        id: "I1", kind: "invoice", customer: "C", date: "2027-01-02", due_date: "2027-02-01", cancelled: false,
        currency: "USD", fx_rate: 80, lines: [{ product: "FG", qty: 1, price: 100, tax_rate: 0 }], payments: [],
      },
      inv2,
    ],
  });
  const cap = capitalAt(ds, new Map(), new Map(), "2027-01-10", 28);
  assert.equal(cap.owedByCustomers, 8035.51);
});

// ---- ED-22: canonical reversalTarget across execution, purchases, orders, capital, journal, stockbooks ----
test("ED-22: reversal_of with custom note is detected everywhere", () => {
  const ds = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    location_products: [lp({ on_hand: 0, unit_cost: 50 })],
    movements: [
      { id: "M1", date: "2027-01-05", type: "receipt", location: "P", product: "FG", qty: 10, reference: "PO1", note: "" },
      { id: "M2", date: "2027-01-06", type: "adjustment", location: "P", product: "FG", qty: -10, reference: "PO1", reversal_of: "M1", note: "Cancelled by supervisor" },
      { id: "M3", date: "2027-01-07", type: "sale", location: "P", product: "FG", qty: 4, reference: "SO1", note: "" },
      { id: "M4", date: "2027-01-08", type: "adjustment", location: "P", product: "FG", qty: 4, reference: "SO1", reversal_of: "M3", note: "Returned shipment" },
    ],
  });
  assert.deepEqual([...reversedMoves(ds)].sort(), ["M1", "M3"]);
  assert.equal(cameIn(ds).get("PO1|FG") ?? 0, 0);
  assert.equal(deliveredOn(ds, "SO1"), 0);
  // Double-reversal via execution.postActual is refused.
  const rev = postActual(ds, { action: "reverse", movement: "M1", date: "2027-01-09" });
  assert.equal(rev.report.ok, false);
  // Reversal counts against original movement's type in journal.balances.
  // M1 (+10 receipt) + M2 (reversal_of M1, signedQty for adjustment qty -10 with reversal_of = +10 -> note manual test checks map lookup)
  const bal = balances(ds).get("P\u0001FG")!;
  assert.equal(bal.by_type.receipt, 20); // M1 (+10) and M2 mapped to receipt (+10 since reversal_of flipped adjustment -10)
  // Using execution-compatible movement (type: receipt, qty: 10, reversal_of: M1 -> signedQty = -10):
  const ds2 = std({
    location_products: [lp({ on_hand: 0, unit_cost: 50 })],
    movements: [
      { id: "M1", date: "2027-01-05", type: "receipt", location: "P", product: "FG", qty: 10, reference: "PO1", note: "" },
      { id: "M2", date: "2027-01-06", type: "receipt", location: "P", product: "FG", qty: 10, reference: "PO1", reversal_of: "M1", note: "Custom undo" },
    ],
  });
  assert.equal(balances(ds2).get("P\u0001FG")!.by_type.receipt, 0);
  const led = stockLedger(ds2, "entity");
  assert.equal(led.postings[1].what, "reversal");
  assert.equal(led.postings[1].reverses, "M1");
  assert.equal(led.stock.get("P\u0001FG")!.qty, 0);
});

// ---- ED-24: ship_from on closed_orders and inventoryPolicy attribution ----
test("ED-24: deliver records ship_from and inventoryPolicy credits the shipping warehouse", () => {
  const ds = base({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    locations: [{ id: "DC", type: "dc" }, { id: "C", type: "customer" }],
    products: [{ id: "FG", type: "FG" }],
    lanes: [{ id: "L", origin: "DC", destination: "C", modes: [{ transit_days: 0, default: true }] }],
    location_products: [lp({ location: "DC", on_hand: 20, unit_cost: 10 })],
    demand: [dem(10, "2027-01-10", { id: "SO-1", location: "C", product: "FG" })],
  });
  const res = postActual(ds, { action: "deliver", order: "SO-1", qty: 10, ship_from: "DC", date: "2027-01-10" });
  assert.equal(res.report.ok, true);
  const closed: any = res.dataset!.closed_orders![0];
  assert.equal(closed.counterparty, "C");
  assert.equal(closed.ship_from, "DC");
  const pol = runInventoryPolicy(res.dataset!);
  const row = pol.rows.find((r) => r.location === "DC" && r.product === "FG")!;
  assert.equal(row.orders, 1);
  assert.equal(row.served, 1);
  // Legacy closed order without ship_from (counterparty = customer "C"), resolved via sale movement at "DC".
  const legacy = structuredClone(res.dataset!);
  delete (legacy.closed_orders![0] as any).ship_from;
  const polLegacy = runInventoryPolicy(legacy);
  const rowLegacy = polLegacy.rows.find((r) => r.location === "DC" && r.product === "FG")!;
  assert.equal(rowLegacy.orders, 1);
  assert.equal(rowLegacy.served, 1);
});

// ---- ED-25: cross-currency credit memo FX diff guard ----
test("ED-25: stockLedger tracks currency on Bill and avoids cross-currency FX diff", () => {
  // Bill: 10 @ $5 USD @ 80 = 4000 INR.
  // Credit memo in INR: 10 @ 420 INR = 4200 INR (cross-currency vs USD bill -> exchange = 0, diff = -200 goes to 5220 under standard control / 1400 under moving avg).
  const dsCross = std({
    settings: { planning_start: "2027-01-10", currency: "INR", fx_rates: { USD: 80 } },
    execution: { price_control: "standard" },
    products: [{ id: "FG", type: "FG", standard_cost: 400 }],
    purchasing_sources: [buy({ currency: "USD", price: 5 })],
    location_products: [lp({ on_hand: 10, unit_cost: 400 })],
    movements: [{ id: "M1", date: "2027-01-05", type: "receipt", location: "P", product: "FG", qty: 10, reference: "PO1" }],
    receipts: [{ id: "PO1", kind: "purchase", location: "P", product: "FG", qty: 0, ordered_qty: 10, source: "PU", price: 5, due_date: "2027-01-05" }],
    supplier_invoices: [
      { id: "SI1", kind: "invoice", supplier: "SUP", date: "2027-01-06", due_date: "2027-02-05", currency: "USD", fx_rate: 80, lines: [{ order: "PO1", product: "FG", qty: 10, price: 5 }], cancelled: false },
      { id: "CM1", kind: "credit_memo", supplier: "SUP", date: "2027-01-07", due_date: "2027-02-06", currency: "INR", fx_rate: 1, lines: [{ order: "PO1", product: "FG", qty: 10, price: 420 }], cancelled: false },
    ],
  });
  const cmCross = stockLedger(dsCross, "entity").postings.find((p) => p.doc === "CM1")!;
  assert.equal(cmCross.rest.find((r) => r.account === ACCOUNT.exchange)?.amount ?? 0, 0);
  assert.equal(cmCross.rest.find((r) => r.account === ACCOUNT.price)?.amount, -200);

  // Same-currency USD credit memo: 10 @ $5 @ 85 = 4250 INR -> FX diff = +250 (posted as -250 to 5250), price diff = 0.
  const dsSame = structuredClone(dsCross);
  dsSame.supplier_invoices![1] = { id: "CM2", kind: "credit_memo", supplier: "SUP", date: "2027-01-07", due_date: "2027-02-06", currency: "USD", fx_rate: 85, lines: [{ order: "PO1", product: "FG", qty: 10, price: 5 }], cancelled: false } as any;
  const cmSame = stockLedger(dsSame, "entity").postings.find((p) => p.doc === "CM2")!;
  assert.equal(cmSame.rest.find((r) => r.account === ACCOUNT.exchange)?.amount, -250);
  assert.equal(cmSame.rest.find((r) => r.account === ACCOUNT.price)?.amount ?? 0, 0);
});

// ---- ED-26: standard control value === qty * standard and MO receipt PPV ----
test("ED-26: standard control keeps value === qty * standard and books MO variance to PPV (5220)", () => {
  // Standard = 100. Ending on_hand = 0 while net moves = +10 - 15 + 10 = +5 -> opening = max(0, 0 - 5) = 0.
  // M1: +10 -> qty 10, val 1000. M2: -15 -> qty clamps 0, stray -500 posted to 5220, val 0. M3: +10 -> qty 10, val 1000 === 10 * 100.
  const dsClamp = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    execution: { price_control: "standard" },
    location_products: [lp({ on_hand: 0, unit_cost: 100 })],
    products: [{ id: "FG", type: "FG", standard_cost: 100 }],
    movements: [
      { id: "M1", date: "2027-01-01", type: "receipt", location: "P", product: "FG", qty: 10, standard_price: 100 },
      { id: "M2", date: "2027-01-02", type: "issue", location: "P", product: "FG", qty: 15, standard_price: 100 },
      { id: "M3", date: "2027-01-03", type: "receipt", location: "P", product: "FG", qty: 10, standard_price: 100 },
    ],
  });
  const lClamp = stockLedger(dsClamp, "entity");
  const bClamp = lClamp.stock.get("P\u0001FG")!;
  assert.equal(bClamp.qty, 10);
  assert.equal(bClamp.value, bClamp.qty * bClamp.standard);
  assert.equal(bClamp.value, 1000);
  assert.equal(lClamp.postings[1].rest.find((r) => r.account === ACCOUNT.price)?.amount, -500);

  // MO receipt: 10 units at unit_cost 120 when standard is 100 -> 1400 gets +1000, 1450 gets -1200, 5220 gets +200.
  const dsMo = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    execution: { price_control: "standard" },
    location_products: [lp({ on_hand: 10, unit_cost: 100 })],
    products: [{ id: "FG", type: "FG", standard_cost: 100 }],
    receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 0, ordered_qty: 10, due_date: "2027-01-05" }],
    movements: [{ id: "M1", date: "2027-01-05", type: "receipt", location: "P", product: "FG", qty: 10, reference: "WO-1", unit_cost: 120, standard_price: 100 }],
  });
  const lMo = stockLedger(dsMo, "entity");
  const moPost = lMo.postings[0];
  assert.equal(moPost.amount, 1000);
  assert.equal(moPost.rest.find((r) => r.account === ACCOUNT.wip)?.amount, -1200);
  assert.equal(moPost.rest.find((r) => r.account === ACCOUNT.price)?.amount, 200);
  assert.equal(lMo.stock.get("P\u0001FG")!.value, 1000);
});

// ---- ED-27: MEIO unbuffered upstream ltStd propagation & pooling() actual LT/service/ltStd ----
test("ED-27: MEIO propagates unbuffered upstream ltStd and pooling uses node LT/ltStd/service_level", () => {
  // Serial P -> DC: P is cross-dock/no_stock (tau=0) with lt=5, ltStd=8; DC is demand-facing (maxService=0, tau=6) with lt=1, ltStd=0.
  // With demand_cv = 0 and mean = 10, DC covers P's ltStd = 8 -> sigma = 10 * 8 = 80 -> meio_ss = 80 * normalInv(0.95) = 131.59.
  const everyDay = { workweek: [0, 1, 2, 3, 4, 5, 6] };
  const daily = (loc: string, qty = 10) => Array.from({ length: 28 }, (_, i) =>
    dem(qty, new Date(Date.UTC(2027, 0, 4 + i)).toISOString().slice(0, 10), { location: loc }));
  const dsMeio = base({
    calendars: [{ id: "ALL", ...everyDay }],
    locations: [{ id: "SUP", type: "supplier", calendar: "ALL" }, { id: "P", type: "plant", calendar: "ALL" }, { id: "DC", type: "dc", calendar: "ALL" }],
    purchasing_sources: [buy({ id: "PU", lead_time_days: 5, lead_time_std_days: 8, price: 100 })],
    lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ transit_days: 1, transit_std_days: 0, default: true }] }],
    location_products: [
      lp({ location: "P", strategy: "MTO", safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0 } }),
      lp({ location: "DC", safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0 } }),
    ],
    demand: daily("DC", 10),
  });
  const invMeio = runInventory(dsMeio);
  const pNode = invMeio.nodes.find((n) => n.location === "P")!;
  const dcNode = invMeio.nodes.find((n) => n.location === "DC")!;
  assert.equal(pNode.meio_net_days, 0);
  assert.equal(r2(dcNode.meio_ss), r2(80 * normalInv(0.95)));

  // Pooling: W1 (lt=1, cv=1.5, mean=10, sl=0.95), W2 (lt=100, cv=0.01, mean=10, sl=0.95).
  // sd1 = 1.5 * 70 / sqrt(7) = 39.68627, var1 = 1 * sd1^2 = 1575.
  // sd2 = 0.01 * 70 / sqrt(7) = 0.264575, var2 = 100 * sd2^2 = 7.
  // z = normalInv(0.95). separate = z * (sqrt(1575) + sqrt(7)); pooled = z * sqrt(1582).
  const dsPool = base({
    calendars: [{ id: "ALL", ...everyDay }],
    locations: [{ id: "P", type: "plant", calendar: "ALL" }, { id: "W1", type: "dc", calendar: "ALL" }, { id: "W2", type: "dc", calendar: "ALL" }, { id: "SUP", type: "supplier", calendar: "ALL" }],
    purchasing_sources: [buy()],
    lanes: [
      { id: "P-W1", origin: "P", destination: "W1", modes: [{ transit_days: 1, default: true }] },
      { id: "P-W2", origin: "P", destination: "W2", modes: [{ transit_days: 100, default: true }] },
    ],
    location_products: [
      lp({ location: "P" }),
      lp({ location: "W1", safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 1.5 } }),
      lp({ location: "W2", safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.01 } }),
    ],
    demand: [...daily("W1", 10), ...daily("W2", 10)],
  });
  const poolRow = runInventory(dsPool).pooling[0];
  const z = normalInv(0.95);
  const expSep = z * (Math.sqrt(1575) + Math.sqrt(7));
  const expPool = z * Math.sqrt(1582);
  assert.ok(poolRow.saving_qty > 0);
  assert.equal(r2(poolRow.separate_ss), r2(expSep));
  assert.equal(r2(poolRow.pooled_ss), r2(expPool));
});

// ---- ED-28: jobwork empty used:{}, counting/takeOut strict null batch, RWK- over-receipt refusal ----
test("ED-28: jobwork used:{}, strict null batch in counting/takeOut, RWK- over-receipt refused", () => {
  // (a) Jobwork back_processed with used: {} treats used as omitted and consumes BOM (2 RM per FG).
  const dsJw = base({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    locations: [{ id: "P", type: "plant" }, { id: "SUP", type: "supplier" }],
    products: [{ id: "FG", type: "FG" }, { id: "RM", type: "RM" }],
    location_products: [lp({ location: "P", product: "FG", on_hand: 0 }), lp({ location: "P", product: "RM", on_hand: 0 })],
    production_sources: [route({ components: [{ product: "RM", qty: 2 }] })],
    receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 5, ordered_qty: 5, due_date: "2027-01-10", source: "PS1" }],
    movements: [{ id: "M1", date: "2027-01-05", type: "issue", location: "P", product: "RM", qty: 10, reference: "WO-1" }],
    challans: [{
      id: "JW-00001", job_worker: "SUP", ship_from: "P", order: "WO-1", sent_on: "2027-01-05",
      lines: [{ product: "RM", qty: 10, value: 10, capital_goods: false, location: "P", movements: ["M1"] }],
      charge: 0, vehicle: "", returns: [], closed_on: null, cancelled: false, note: "",
    }],
  });
  const jwDone = JOBWORK.back_processed(dsJw, { id: "JW-00001", qty: 3, used: {} } as any, "2027-01-10");
  // 3 FG * 2 RM = 6 RM consumed from challan (4 RM remain, not 10).
  assert.deepEqual(jwDone.dataset.challans![0].returns![0].used, { RM: 6 });

  // (b) Strict null batch drains ONLY unbatched stock, leaving FEFO batch B1 untouched.
  const dsBatch = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    batches: [{ product: "FG", id: "B1", made_on: "2027-01-01", expires_on: "2027-02-01" }],
    location_products: [lp({ location: "P", product: "FG", on_hand: 10 })],
    movements: [{ id: "M1", date: "2027-01-01", type: "receipt", location: "P", product: "FG", qty: 6, batch: "B1" }],
  });
  // Unbatched = 4, B1 = 6. Strict null taking 5 must refuse instead of draining B1.
  assert.throws(() => takeOut(structuredClone(dsBatch), "P", "FG", 5, { batch: null, strictBatch: true, on: "2027-01-10" }), /Unbatched stock/);
  const pieces = takeOut(structuredClone(dsBatch), "P", "FG", 4, { batch: null, strictBatch: true, on: "2027-01-10" });
  assert.deepEqual(pieces, [{ batch: null, stock_type: "unrestricted", qty: 4 }]);
  // countDocument count_post on unbatched row (batch: null, book 4, counted 1 -> -3) must only adjust batch: null.
  const opened = structuredClone(dsBatch);
  const docId = countDocument(opened, "count_doc", { nodes: [{ location: "P", product: "FG" }] }, "2027-01-10").doc!;
  countDocument(opened, "count_enter", { doc: docId, counts: [{ location: "P", product: "FG", batch: "B1", qty: 6 }, { location: "P", product: "FG", batch: null, qty: 1 }] }, "2027-01-10");
  const posted = countDocument(opened, "count_post", { doc: docId }, "2027-01-10");
  const adj = opened.movements!.find((m) => posted.movements.includes(m.id))!;
  assert.equal(adj.batch ?? null, null);
  assert.equal(adj.qty, -3);

  // (c) RWK- over-receipt (rQty > rec.qty) is refused.
  const dsRwk = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    location_products: [lp({ location: "P", product: "FG", on_hand: 10, blocked_qty: 10 })],
    receipts: [{ id: "RWK-0001", kind: "production", location: "P", product: "FG", qty: 3, ordered_qty: 3, due_date: "2027-01-10" }],
  });
  const rwkRes = postActual(dsRwk, { action: "receive", order: "RWK-0001", qty: 5, date: "2027-01-10" });
  assert.equal(rwkRes.report.ok, false);
  assert.match(rwkRes.report.message, /Only 3 remain/);
});

// ---- ED-29: lotExpiry tupleKey, computeBinBalances signedQty/reversals, refill/wave filtering, AsyncLocalStorage ----
test("ED-29: WMS lotExpiry tupleKey, signed bin balances, refill allocation/filtering, wave filtering, AsyncLocalStorage", async () => {
  const dsWms = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    products: [{ id: "P1", type: "FG" }, { id: "P2", type: "FG" }],
    batches: [
      { product: "P1", id: "260101-1", made_on: "2027-01-01", expires_on: "2027-02-10" },
      { product: "P2", id: "260101-1", made_on: "2027-01-01", expires_on: "2028-04-01" },
    ],
    storage_types: [{ location: "P", id: "RES", name: "Reserve" }, { location: "P", id: "PICK", name: "Pick" }],
    bins: [
      { location: "P", id: "RES-1", storage_type: "RES" },
      { location: "P", id: "RES-BLK", storage_type: "RES", blocked: true },
      { location: "P", id: "PICK-A", storage_type: "PICK", product: "P1", min_qty: 5, max_qty: 10 },
      { location: "P", id: "PICK-B", storage_type: "PICK", product: "P1", min_qty: 5, max_qty: 10 },
    ] as any,
    location_products: [lp({ location: "P", product: "P1", on_hand: 30 }), lp({ location: "P", product: "P2", on_hand: 5 })],
    movements: [
      { id: "M1", date: "2027-01-02", type: "receipt", location: "P", product: "P1", qty: 15, batch: "260101-1", to_bin: "RES-1" },
      { id: "M2", date: "2027-01-03", type: "adjustment", location: "P", product: "P1", qty: -5, batch: "260101-1", to_bin: "RES-1" },
      { id: "M3", date: "2027-01-04", type: "receipt", location: "P", product: "P1", qty: 10, batch: "260101-1", stock_type: "blocked", to_bin: "RES-1" },
      { id: "M4", date: "2027-01-04", type: "receipt", location: "P", product: "P1", qty: 10, batch: "260101-1", to_bin: "RES-BLK" },
      { id: "M5", date: "2027-01-05", type: "receipt", location: "P", product: "P2", qty: 5, batch: "260101-1", to_bin: "RES-1" },
    ] as any,
    deliveries: [{ id: "DL-1", ship_from: "P", lines: [{ order: "SO-1", product: "P1", qty: 15 }] }] as any,
  });
  const view = runWarehouseEngine(dsWms, "P");
  const p1Free = view.bins.find((b) => b.bin === "RES-1" && b.product === "P1" && b.stock_type === "unrestricted")!;
  assert.equal(p1Free.qty, 10); // 15 + (-5) = 10, not 20
  assert.equal(p1Free.expires_on, "2027-02-10"); // not overwritten by P2's 2028-04-01

  // Refill across PICK-A (needs 10) and PICK-B (needs 10) with only 10 usable in RES-1 (skipping blocked stock and RES-BLK):
  const refill = proposeRefill(dsWms, "P");
  assert.equal(refill.moves.length, 1);
  assert.equal(refill.moves[0].qty, 10);
  assert.equal(refill.moves[0].from_bin, "RES-1");
  assert.ok(refill.notes.some((n) => n.includes("PICK-B") && n.includes("short by 10")));

  // Wave picks only 10 usable units from RES-1 (ignores blocked stock and blocked bin RES-BLK).
  const wave = executeWarehouseAction(dsWms, "wave", { location: "P", deliveries: ["DL-1"] });
  const pickedTotal = wave.dataset.warehouse_tasks!.reduce((s: number, t: any) => s + t.qty, 0);
  assert.equal(pickedTotal, 10);

  // AsyncLocalStorage concurrent isolation: two overlapping async calls in extreme time zones stay isolated.
  const noTz = std({ settings: { timezone: undefined } as any });
  const expKiri = dayIn("Pacific/Kiritimati");
  const expHono = dayIn("Pacific/Honolulu");
  const [gotKiri, gotHono] = await Promise.all([
    readFrom("Pacific/Kiritimati", async () => {
      await new Promise((r) => setTimeout(r, 20));
      return dayNow(noTz);
    }),
    readFrom("Pacific/Honolulu", async () => {
      await new Promise((r) => setTimeout(r, 5));
      return dayNow(noTz);
    }),
  ]);
  assert.equal(gotKiri, expKiri);
  assert.equal(gotHono, expHono);
});

// ---- ED-30: intercompany basis & note ----
test("ED-30: runIntercompanyEngine preserves cancelled-bill exclusion and labels basis explicitly", () => {
  const ds = std({ settings: { planning_start: "2027-01-10", currency: "INR" } });
  const v: any = runIntercompanyEngine(ds);
  assert.equal(v.basis, "excluding_cancelled_supplier_invoices");
  assert.ok(v.notes.some((n: string) => /exclude cancelled supplier bills/i.test(n)));
});

// ---- ED-31: variants cost_delta without legacy unit_cost clobber + inherited customer_prices ----
test("ED-31: configureVariant keeps conversion_cost_per_unit separate from legacy unit_cost and inherits customer_prices", () => {
  const ds = base({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    locations: [{ id: "P", type: "plant" }, { id: "C", type: "customer" }, { id: "SUP", type: "supplier" }],
    products: [{ id: "FG", type: "FG", price: 1000 }, { id: "RM", type: "RM" }],
    location_products: [lp({ location: "P", product: "FG" }), lp({ location: "P", product: "RM", on_hand: 100 })],
    purchasing_sources: [buy({ product: "RM", price: 10 })],
    lanes: [{ id: "L", origin: "P", destination: "C", modes: [{ transit_days: 1, default: true }] }],
    production_sources: [{
      id: "PS1", location: "P", product: "FG", output_qty: 1, components: [{ product: "RM", qty: 2 }],
      unit_cost: 500, conversion_cost_per_unit: 50,
    } as any],
    variant_options: [{ product: "FG", group: "Finish", code: "GL", name: "Gloss", price_delta: 20, cost_delta: 10 }],
    customer_prices: [{ customer: "C", product: "FG", price: 900, discount: 0.1 }],
  });
  // Cost = 2 * 10 (RM) + 50 (base conversion, NOT 500 unit_cost!) + 10 (cost_delta) = 80.
  // Price = (900 + 20) * (1 - 0.1) = 920 * 0.9 = 828.
  const cfg = configureVariant(ds, { product: "FG", selections: { Finish: "GL" }, qty: 5, customer: "C" });
  assert.equal(cfg.unit_cost, 80);
  assert.equal(cfg.unit_price, 828);
});

// ---- ED-39, ED-41, ED-44, ED-45 ----
test("ED-39/41/44/45: strict dates, scaled rounding, rateKnown, Infinity guard, unitvalue, zero price, approval tamper", () => {
  const ds = std({ settings: { planning_start: "2027-01-10", currency: "INR", fx_rates: { USD: 1, EUR: -5 } } });
  // ED-39
  assert.throws(() => rollForward(ds, "2026-02-30"), /Pick the day/);
  assert.throws(() => salesOrder(ds, { action: "accept", order: { location: "P", product: "FG", qty: 5, date: "2026-02-30" } }), /date/);
  assert.equal(r3(1.0055), 1.006);
  assert.equal(r3(-1.0055), -1.006);
  assert.equal(Object.is(r3(-0), 0), true);

  // ED-41
  assert.equal(rateKnown(ds, "INR"), true);
  assert.equal(rateKnown(ds, "USD"), true); // explicit rate 1 is known!
  assert.equal(rateKnown(ds, "GBP"), false); // missing rate
  assert.equal(rateKnown(ds, "EUR"), false); // invalid negative rate

  // ED-44
  const withSo = std({ demand: [dem(10, "2027-01-15", { id: "SO-1", location: "P", product: "FG" })] });
  assert.throws(() => salesOrder(withSo, { action: "change", id: "SO-1", changes: { price: Infinity } }), /finite/);
  assert.throws(() => salesOrder(ds, { action: "accept", order: { location: "P", product: "FG", qty: Infinity, date: "2027-01-15" } }), /above zero/);

  // ED-45 unitvalue & zero purchase price (note BUY-07: purchasing_sources price=0 means unset) & approval value tamper
  const tiny = std({ purchasing_sources: [buy({ price: 0.004 })] });
  assert.equal(unitValueOf(tiny, "P", "FG").value, 0.004);
  const negStd = base({ products: [{ id: "FG", type: "FG", standard_cost: -5 }], location_products: [lp()] });
  assert.equal(unitValueOf(negStd, "P", "FG").value, 0);
  const freeSrc: any = buy({ price: 0 });
  assert.equal(agreedPrice(std(), freeSrc, 10, "2027-01-10").price, null);
  const dsFree = std({
    purchasing_sources: [freeSrc],
    receipts: [{ id: "PO1", kind: "purchase", location: "P", product: "FG", qty: 10, source: "PU", price: 0, due_date: "2027-01-10" }],
  });
  assert.equal(receivedCost(dsFree, dsFree.receipts![0]), 0);
  const poBefore = std({
    purchasing: { release_levels: [{ name: "L1", above: 100, approvers: ["alice"] }] },
    purchase_orders: [{ id: "PO-1", supplier: "SUP", location: "P", order_date: "2027-01-01", currency: "INR", approved: true, approvals: [{ level: "L1", by: "alice", on: "2027-01-02", value: 500 }] }],
    receipts: [{ id: "PO-1/10", po: "PO-1", kind: "purchase", location: "P", product: "FG", qty: 5, price: 100, due_date: "2027-01-10" }],
  });
  const poTampered = structuredClone(poBefore);
  poTampered.purchase_orders![0].approvals![0].value = 99999;
  assert.match(releaseProblem(poBefore, poTampered, false) ?? "", /can't be changed/);
});

// ---- ED-46 & ED-47 & ED-50 & ED-52 ----
test("ED-46/47/50/52: dropship booked FX, yields source match, QM pareto/rework, rework settle, valuation, pickList, countBack, ROP=0, serialsOut", () => {
  // ED-46 dropship booked FX: cost $10 @ booked 80 = 800 (live 90 ignored), price 1000 -> margin (1000 - 800) * 5 = 1000.
  const dsDrop = std({
    settings: { planning_start: "2027-01-10", currency: "INR", fx_rates: { USD: 90 } },
    third_party_orders: [{
      id: "TP-1", customer: "C", product: "FG", supplier: "SUP", qty: 5, date: "2027-01-10", price: 1000, cost: 10, currency: "USD",
      ordered_on: "2027-01-01", sent_on: "2027-01-02", shipments: [{ date: "2027-01-05", qty: 5, reference: "DN1", final: true, short: 0, fx_rate: 80 }],
      cancelled: false, note: "",
    }],
  });
  assert.equal(dropShipView(dsDrop).orders[0].margin, 1000);

  // ED-46 measuredYields prefers explicit o.source ("PS-B") over earlier same-loc/prod source ("PS-A").
  const dsYield = base({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    products: [{ id: "FG", type: "FG" }, { id: "RM", type: "RM" }],
    location_products: [lp({ location: "P", product: "FG" }), lp({ location: "P", product: "RM" })],
    production_sources: [
      { id: "PS-A", location: "P", product: "FG", output_qty: 1, components: [{ product: "RM", qty: 1 }] },
      { id: "PS-B", location: "P", product: "FG", output_qty: 1, components: [{ product: "RM", qty: 4 }] },
    ],
    receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 10, source: "PS-B", due_date: "2027-01-10" }],
    movements: [
      { id: "M1", date: "2027-01-05", type: "issue", location: "P", product: "RM", qty: 40, reference: "WO-1", note: "Parts used, as entered" },
      { id: "M2", date: "2027-01-06", type: "receipt", location: "P", product: "FG", qty: 10, reference: "WO-1" },
    ],
  });
  const yr = measuredYields(dsYield);
  assert.equal(yr[0].source, "PS-B");
  assert.equal(yr[0].scrap_measured, 0);

  // ED-46 QM per-decision defect pareto + createQmLot no phantom batch.
  const dsQm = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    location_products: [lp({ location: "P", product: "FG", on_hand: 10 })],
  });
  const createdLot = createQmLot(dsQm, { location: "P", product: "FG", qty: 10, batch: "GHOST" });
  assert.equal(createdLot.ok, true);
  assert.equal(createdLot.lot!.batch, "");
  const d1 = recordQmDecision(createdLot.dataset, { lot_id: createdLot.lot!.id, scrap_qty: 4, defect_code: "DENT" });
  const d2 = recordQmDecision(d1.dataset, { lot_id: createdLot.lot!.id, scrap_qty: 2, defect_code: "SCRATCH" });
  const pareto = buildQmView(d2.dataset).defect_pareto;
  assert.deepEqual(pareto.map((p) => [p.code, p.qty]), [["DENT", 4], ["SCRATCH", 2]]);

  // ED-46 settleRework leaves batched RWK-B1 untouched when unbatched/B2 stock drops, and uses posting date.
  const dsSettleBefore = std({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    batches: [{ product: "FG", id: "B1", made_on: "2027-01-01", expires_on: "2027-02-01" }, { product: "FG", id: "B2", made_on: "2027-01-01", expires_on: "2027-02-01" }],
    location_products: [lp({ location: "P", product: "FG", on_hand: 10, blocked_qty: 10 })],
    movements: [
      { id: "M1", date: "2027-01-02", type: "receipt", location: "P", product: "FG", qty: 5, batch: "B1", stock_type: "blocked" },
      { id: "M2", date: "2027-01-02", type: "receipt", location: "P", product: "FG", qty: 5, batch: "B2", stock_type: "blocked" },
    ],
    receipts: [
      { id: "RWK-1", kind: "production", location: "P", product: "FG", qty: 5, ordered_qty: 5, batch: "B1", due_date: "2027-01-15" },
      { id: "RWK-2", kind: "production", location: "P", product: "FG", qty: 5, ordered_qty: 8, batch: "B2", due_date: "2027-01-15" },
    ],
  });
  const dsSettleAfter = structuredClone(dsSettleBefore);
  dsSettleAfter.location_products![0].on_hand = 5;
  dsSettleAfter.location_products![0].blocked_qty = 5;
  dsSettleAfter.movements!.push({ id: "M3", date: "2027-01-12", type: "scrap", location: "P", product: "FG", qty: 5, batch: "B2", stock_type: "blocked" } as any);
  settleRework(dsSettleBefore, dsSettleAfter, "2027-01-12");
  assert.equal(dsSettleAfter.receipts!.length, 1);
  assert.equal(dsSettleAfter.receipts![0].id, "RWK-1");
  assert.equal(dsSettleAfter.closed_orders![0].closed_on, "2027-01-12");

  // ED-46 ledger co-product leftover holding cost stays reconciled.
  const dsCo = base({
    settings: { planning_start: "2027-01-04", currency: "INR", wacc: 0.12, holding_spread: 0.08 },
    products: [{ id: "FG", type: "FG", price: 200 }, { id: "CO", type: "FG", price: 50 }, { id: "RM", type: "RM" }],
    location_products: [lp({ location: "P", product: "FG" }), lp({ location: "P", product: "CO" }), lp({ location: "P", product: "RM" })],
    purchasing_sources: [buy({ product: "RM", price: 10 })],
    production_sources: [{
      id: "PS1", location: "P", product: "FG", output_qty: 1, components: [{ product: "RM", qty: 1 }],
      co_products: [{ product: "CO", qty: 1, cost_share: 0.2 }],
    }],
    demand: [dem(100, "2027-01-18", { id: "S1", location: "P", product: "FG" })],
  });
  const cts = costToServe(dsCo, computePlanBundle(dsCo));
  assert.equal(cts.reconciliation.reconciled, true);

  // ED-47 runValuationEngine includes movement-only rows; buildPickList prefers t.order; co-product inspect_on_receipt.
  const dsMovOnly = std({
    location_products: [],
    movements: [{ id: "M1", date: "2027-01-05", type: "receipt", location: "P", product: "FG", qty: 7, unit_cost: 10 }],
  });
  assert.equal(runValuationEngine(dsMovOnly).rows.length, 1);
  assert.equal(runValuationEngine(dsMovOnly).rows[0].qty, 7);

  const dsPick = std({
    waves: [{ id: "W1", location: "P", created_on: "2027-01-10", deliveries: ["DL-1"], status: "open" }] as any,
    deliveries: [{ id: "DL-1", ship_from: "P", lines: [{ order: "SO-A", product: "FG", qty: 5 }, { order: "SO-B", product: "FG", qty: 5 }] }] as any,
    warehouse_tasks: [{ id: "WT-1", kind: "pick", wave: "W1", delivery: "DL-1", order: "SO-B", product: "FG", qty: 5, from_bin: "B1", status: "open" }] as any,
  });
  assert.equal(buildPickList(dsPick, "W1").rows[0].deliveries[0].order, "SO-B");

  const dsCoQm = base({
    settings: { planning_start: "2027-01-10", currency: "INR" },
    locations: [{ id: "P", type: "plant" }],
    products: [{ id: "FG", type: "FG" }, { id: "CO", type: "FG", inspect_on_receipt: true }],
    location_products: [lp({ location: "P", product: "FG" }), lp({ location: "P", product: "CO" })],
    production_sources: [{ id: "PS1", location: "P", product: "FG", output_qty: 1, components: [], co_products: [{ product: "CO", qty: 2, cost_share: 0.2 }] }],
    receipts: [{ id: "WO-1", kind: "production", location: "P", product: "FG", qty: 3, source: "PS1", due_date: "2027-01-10" }],
  });
  const coRec = postActual(dsCoQm, { action: "receive", order: "WO-1", qty: 3, date: "2027-01-10" });
  assert.equal(coRec.report.ok, true);
  assert.equal(buildQmView(coRec.dataset!).kpis.units_in_qa, 6);

  // ED-50 countBack wide gap exactness: 1000 on 2026-12-25, 500 on 2020-01-01, owed 1250, asOf 2027-01-04.
  // diffDays(2020-01-01, 2027-01-04) = 2560 (2020 & 2024 leap years: 7*365 + 2 + 3 = 2560). days = 2559, left = 250 / 500 = 0.5 -> 2559.5.
  assert.equal(countBack(1250, new Map([["2026-12-25", 1000], ["2020-01-01", 500]]), "2027-01-04"), 2559.5);

  // ED-52 serialsOut rejects fractional qty; stockbooks cancel with missing e.invoice does not throw.
  const dsSer = base({
    products: [{ id: "FG", type: "FG", serial_numbers: true }],
    location_products: [lp({ location: "P", product: "FG", on_hand: 2 })],
  });
  assert.throws(() => serialsOut(dsSer, "P", "FG", 1.5, 2), /whole units/);
  const dsMissingInv = std({
    supplier_invoices: [{
      id: "SI-1", kind: "invoice", supplier: "SUP", date: "2027-01-05", due_date: "2027-02-05",
      currency: "INR", lines: [{ order: "PO1", product: "FG", qty: 5, price: 10 }],
      cancelled: true, cancelled_on: "2027-01-06", cancelled_entry: { invoice: "NONEXISTENT", movement: "", no: 1 },
    } as any],
  });
  assert.doesNotThrow(() => stockLedger(dsMissingInv, "entity"));
});
