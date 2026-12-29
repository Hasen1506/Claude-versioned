// Hand-worked anti-regression tests for Wave 2 commercial, S&OP, GST/Tally/E-Invoice,
// portal, tower, buyingview, and analytics audit fixes (2026-12-26).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyWhatIfChips,
  runFinance,
  runStrategyAdvisor,
  runTower,
} from "../../server/engine/analytics.ts";
import { confirmLines, purchasingAction, sendBack } from "../../server/engine/buying.ts";
import { runPurchasing } from "../../server/engine/buyingview.ts";
import {
  buildAccountingView,
  exportAccounting,
  exportAccountingCsv,
  exportAccountingTallyXml,
  exportEinvoiceJson,
  exportGstr1Csv,
} from "../../server/engine/commercial.ts";
import { applyPortalAction, buildPortalView, generateUblOrderXml } from "../../server/engine/portal.ts";
import { salesAction, toBill } from "../../server/engine/selling.ts";
import { releaseSop, runSop } from "../../server/engine/sop.ts";
import type { Dataset } from "../../server/types.ts";
import { base, buy, dem, lp, res, route, std } from "./fixtures.ts";

const START = "2027-01-04";
const near = (a: number | null | undefined, b: number, eps = 1e-6, what = "") =>
  assert.ok(a != null && Math.abs(a - b) <= eps, `${what}: expected ${b}, got ${a}`);

// --------------------------------------------------------------------------- ED-2 & ED-43 (sop.ts)
test("ED-2 releaseSop subtracts retained sales_order quantities so demand is never double-counted", () => {
  // Case 1: Only a sales order of 500 units, no forecast.
  // Unconstrained sales = 500. Kept SO = 500 -> SOP-* forecast must emit 0 (total = 500, NOT 1000).
  const onlySo = std({
    location_products: [lp({ on_hand: 500 })],
    demand: [dem(500, "2027-01-10", { id: "SO-1", kind: "sales_order", location: "C" })],
    lanes: [{ id: "PC", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: 0 }] }],
    purchasing_sources: [buy({ price: 10 })],
  });
  const rel1 = releaseSop(onlySo);
  const so1 = (rel1.dataset.demand ?? []).filter((d) => d.kind === "sales_order").reduce((s, d) => s + d.qty, 0);
  const fc1 = (rel1.dataset.demand ?? []).filter((d) => d.id?.startsWith("SOP-")).reduce((s, d) => s + d.qty, 0);
  assert.equal(so1, 500);
  assert.equal(fc1, 0);
  assert.equal(so1 + fc1, 500);

  // Case 2: SO = 200 + forecast = 500 in bucket 0 -> total demand = 500 (bundle consumes forecast by SO=200 leaving 300 fc).
  // Kept SO = 200 -> emitted SOP-* forecast = 500 - 200 = 300 -> total released demand = 500.
  const mixed = std({
    location_products: [lp({ on_hand: 500 })],
    demand: [
      dem(200, "2027-01-10", { id: "SO-1", kind: "sales_order", location: "C" }),
      dem(500, "2027-01-10", { id: "FC-1", kind: "forecast", location: "C" }),
    ],
    lanes: [{ id: "PC", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: 0 }] }],
    purchasing_sources: [buy({ price: 10 })],
  });
  const rel2 = releaseSop(mixed);
  const so2 = (rel2.dataset.demand ?? []).filter((d) => d.kind === "sales_order").reduce((s, d) => s + d.qty, 0);
  const fc2 = (rel2.dataset.demand ?? []).filter((d) => d.id?.startsWith("SOP-")).reduce((s, d) => s + d.qty, 0);
  near(so2, 200, 1e-3, "kept SO");
  near(fc2, 300, 1e-3, "SOP forecast = 500 - 200");
  near(so2 + fc2, rel2.release.constrained_qty, 1e-2, "total released equals constrained sales");
});

test("ED-43 releaseSop keeps long SOP-* IDs unique across buckets and MILP FTL indexes departure bucket t0", () => {
  const longLoc = "CUSTOMER_LOCATION_WITH_A_VERY_LONG_IDENTIFIER_1234567890";
  const longProd = "FINISHED_GOOD_WITH_A_VERY_LONG_IDENTIFIER_1234567890";
  const ds = base({
    settings: { planning_start: "2027-01-04", horizon_days: 90, currency: "INR" },
    locations: [
      { id: "P", name: "Plant", type: "plant" },
      { id: longLoc, name: "Long Customer", type: "customer" },
    ],
    products: [{ id: longProd, name: "Long Prod", type: "FG", price: 100, standard_cost: 50, weight_kg: 10 }],
    location_products: [{ location: "P", product: longProd, on_hand: 1000, unit_cost: 50 }],
    lanes: [{
      id: "L1", origin: "P", destination: longLoc, products: [longProd],
      modes: [{ mode: "road", default: true, transit_days: 30, vehicle_capacity_kg: 100, cost_per_shipment: 500, capacity_units_per_week: 50 }],
    }],
    demand: [
      { id: "F1", kind: "forecast", location: longLoc, product: longProd, date: "2027-02-10", qty: 20, priority: 3 },
      { id: "F2", kind: "forecast", location: longLoc, product: longProd, date: "2027-03-15", qty: 20, priority: 3 },
    ],
    sop: {
      mode: "cost", bucket: "month", backlog_rate_per_day: 0.005, lost_sale_rate: 2,
      ss_shortfall_rate_per_day: 0.002, allow_overtime: false, demand_factor: 1, capacity_factor: 1,
      capacity_add_hours_per_week: {}, milp: true, enforce_ftl: true,
    } as any,
  });
  const sop = runSop(ds);
  assert.equal(sop.ok, true);
  // With transit=30d (off=1 bucket), delivery in bucket 1 (Feb) departs in bucket 0 (Jan).
  // Both laneLoad and FTL truck dispatch must index departure bucket t0=0, so bucket 1 has 0 trucks and total trucks >= 1.
  const milp = (sop as any).milp;
  assert.ok(milp.integer_trucks >= 1, `expected >= 1 integer truck, got ${milp.integer_trucks}`);

  const rel = releaseSop(ds);
  const sopIds = (rel.dataset.demand ?? []).filter((d) => d.id?.startsWith("SOP-")).map((d) => d.id!);
  assert.ok(sopIds.length >= 2, `expected >= 2 SOP forecast rows, got ${sopIds.length}`);
  assert.equal(new Set(sopIds).size, sopIds.length, "SOP-* IDs must be unique even when truncated <= 64 chars");
  assert.ok(sopIds.every((id) => id.length <= 64));
});

// --------------------------------------------------------------------------- ED-13 & ED-14 (commercial.ts GST)
const gstCompany = (invoices: any[], over: Record<string, unknown> = {}) => ({
  settings: {
    planning_start: "2026-01-31", currency: "INR", company_name: "Asha Pumps",
    company_tax_id: "27AABCA1111D1Z5", company_region: "Maharashtra",
    company_address: "4 Mill Road\nMumbai 400001", ...over,
  },
  locations: [
    { id: "MH", name: "MH Buyer", type: "customer", tax_id: "27AABCT2222E1Z8", region: "Maharashtra", address: "9 Link Rd, Pune 411001" },
    { id: "DD", name: "DD Buyer", type: "customer", tax_id: "25AABCT2222E1Z8", address: "1 Sea Rd, Daman 396210" },
    { id: "B2C", name: "Retail B2C", type: "customer" },
  ],
  products: [{ id: "P", name: "Pump", base_uom: "EA", hsn_code: "8413" }],
  invoices,
}) as unknown as Dataset;

test("ED-13 exportEinvoiceJson reconciles ItemList sums to ValDtls to 0.00 and honors tax_split and UT 25->26", () => {
  // 3 separate lines of 1 x 33.36 at 18%:
  // Taxable = 3 x 33.36 = 100.08. Exact tax = 100.08 * 0.18 = 18.0144 -> 18.01.
  // For cgst_sgst: CGST = 9.01, SGST = 9.00, TotInvVal = 118.09.
  // Per-line unadjusted would be 3 x 6.00 = 18.00 (9.00 + 9.00, 118.08) -> off by 0.01!
  const ds = gstCompany([
    {
      id: "INV-IGST", kind: "invoice", customer: "MH", date: "2026-01-10", due_date: "2026-02-10",
      tax_split: "igst", tax_rate: 0.18, payments: [],
      lines: [{ product: "P", qty: 1, price: 33.36 }, { product: "P", qty: 1, price: 33.36 }, { product: "P", qty: 1, price: 33.36 }],
    },
    {
      id: "INV-CGST", kind: "invoice", customer: "MH", date: "2026-01-10", due_date: "2026-02-10",
      tax_split: "cgst_sgst", tax_rate: 0.18, payments: [],
      lines: [{ product: "P", qty: 1, price: 33.36 }, { product: "P", qty: 1, price: 33.36 }, { product: "P", qty: 1, price: 33.36 }],
    },
    {
      id: "INV-UT", kind: "invoice", customer: "DD", date: "2026-01-10", due_date: "2026-02-10",
      tax_rate: 0.18, payments: [], lines: [{ product: "P", qty: 1, price: 100 }],
    },
  ], { company_tax_id: "27AABCA1111D1Z5" });

  // First check MH invoices (both have GSTIN 27): INV-IGST honors explicit tax_split="igst"!
  const parsed = JSON.parse(exportEinvoiceJson(ds).text);
  const sum = (arr: any[], k: string) => Math.round(arr.reduce((s, x) => s + x[k], 0) * 100) / 100;

  const igst = parsed.find((x: any) => x.DocDtls.No === "INV-IGST");
  assert.deepEqual(igst.ValDtls, { AssVal: 100.08, CgstVal: 0, SgstVal: 0, IgstVal: 18.01, TotInvVal: 118.09 });
  assert.equal(sum(igst.ItemList, "AssAmt"), igst.ValDtls.AssVal);
  assert.equal(sum(igst.ItemList, "IgstAmt"), igst.ValDtls.IgstVal);
  assert.equal(sum(igst.ItemList, "TotItemVal"), igst.ValDtls.TotInvVal);

  const cgst = parsed.find((x: any) => x.DocDtls.No === "INV-CGST");
  assert.deepEqual(cgst.ValDtls, { AssVal: 100.08, CgstVal: 9.01, SgstVal: 9, IgstVal: 0, TotInvVal: 118.09 });
  assert.equal(sum(cgst.ItemList, "CgstAmt"), cgst.ValDtls.CgstVal);
  assert.equal(sum(cgst.ItemList, "SgstAmt"), cgst.ValDtls.SgstVal);
  assert.equal(sum(cgst.ItemList, "TotItemVal"), cgst.ValDtls.TotInvVal);

  // UT 25 vs 26 aliases to 26 (CGST+SGST when no explicit tax_split)
  const utDs = gstCompany([
    { id: "INV-UT", kind: "invoice", customer: "DD", date: "2026-01-10", due_date: "2026-02-10", tax_rate: 0.18, payments: [], lines: [{ product: "P", qty: 1, price: 100 }] },
  ], { company_tax_id: "26AABCA1111D1Z5", company_region: "Dadra and Nagar Haveli and Daman and Diu" });
  const [ut] = JSON.parse(exportEinvoiceJson(utDs).text);
  assert.deepEqual(ut.ValDtls, { AssVal: 100, CgstVal: 9, SgstVal: 9, IgstVal: 0, TotInvVal: 118 });
  assert.equal(ut.BuyerDtls.Pos, "26");
});

test("ED-14 GSTR-1 routes B2C cancellations to B2CS (never CDNR) and e-invoice retains cross-period cancellations", () => {
  const ds = gstCompany([
    {
      id: "INV-B2C", kind: "invoice", customer: "B2C", date: "2026-01-10", due_date: "2026-01-10",
      cancelled: true, cancelled_on: "2026-02-05", tax_split: "igst", tax_rate: 0.18, payments: [],
      lines: [{ product: "P", qty: 1, price: 100 }],
    },
    {
      id: "INV-B2B", kind: "invoice", customer: "MH", date: "2026-01-10", due_date: "2026-02-10",
      cancelled: true, cancelled_on: "2026-02-05", tax_split: "cgst_sgst", tax_rate: 0.18, payments: [],
      lines: [{ product: "P", qty: 1, price: 100 }],
    },
  ]);

  const febGstr1 = exportGstr1Csv(ds, "2026-02-01", "2026-02-28").text;
  const b2cRow = febGstr1.split("\n").find((l) => l.includes("INV-B2C"))!;
  const b2bRow = febGstr1.split("\n").find((l) => l.includes("INV-B2B"))!;
  assert.match(b2cRow, /,B2CS,/);
  assert.doesNotMatch(b2cRow, /,CDNR,/);
  assert.match(b2bRow, /,CDNR,/);

  // E-invoice for Jan retains INV-B2B (cancelled Feb 5 > Jan 31); Feb excludes it.
  const janEinv = JSON.parse(exportEinvoiceJson(ds, "2026-01-01", "2026-01-31").text);
  assert.deepEqual(janEinv.map((x: any) => x.DocDtls.No), ["INV-B2B"]);
  assert.throws(() => exportEinvoiceJson(ds, "2026-01-01", "2026-02-28"), /no invoice to a customer/);
});

// --------------------------------------------------------------------------- ED-15 & UX-2 (commercial.ts)
test("ED-15 preserves KWD 3-decimal precision, clears multi-installment FX residual on final payment, and notes cash discount GST", () => {
  const kwdDs: Dataset = {
    settings: { planning_start: "2026-01-10", currency: "KWD", company_name: "Gulf Co" },
    locations: [{ id: "C1", name: "Kuwait Buyer", type: "customer" }],
    products: [{ id: "P", name: "Part", type: "FG", price: 1.234 }],
    invoices: [{
      id: "INV-1", kind: "invoice", customer: "C1", date: "2026-01-10", due_date: "2026-02-10",
      tax_rate: 0, discount: 0.1, discount_date: "2026-01-20",
      payments: [{ date: "2026-01-15", amount: 1.111, discount: 0.123 }],
      lines: [{ product: "P", qty: 1, price: 1.234 }],
    }],
  } as unknown as Dataset;
  const view = buildAccountingView(kwdDs);
  assert.equal(view.vouchers[0].currency_digits, 3);
  assert.ok(view.notes.some((n) => n.includes("4100") && n.includes("2200")));
  const tallyXml = exportAccountingTallyXml(kwdDs).text;
  assert.match(tallyXml, /<AMOUNT>1\.234<\/AMOUNT>/);
  const csv = exportAccountingCsv(kwdDs).text;
  assert.match(csv, /,1\.234,/);

  // Multi-installment foreign-currency supplier invoice:
  // 3.00 USD at 80.004 INR/USD => invoice booked AP = round(3.00 * 80.004) = round(240.012) = 240.01 INR.
  // 3 payments of 1.00 USD each: raw 80.00, 80.00, 80.00 = 240.00 (0.01 short!).
  // Final installment must book residual +0.01 to AP 2100 (80.01) & FX 5250 (-0.01) so AP 2100 === 0.00!
  const fxDs = base({
    settings: { planning_start: "2026-01-10", currency: "INR", company_name: "India Co", fx_rates: { USD: 80.004 } },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "S", name: "Vendor", type: "supplier" }],
    products: [{ id: "RM", name: "Part", type: "RM", standard_cost: 80.004 }],
    location_products: [{ location: "P", product: "RM", on_hand: 0, unit_cost: 80.004 }],
    purchasing_sources: [{ id: "PS1", supplier: "S", location: "P", product: "RM", price: 1, currency: "USD", lead_time_days: 1 }],
    purchase_orders: [{ id: "PO-1", kind: "standard", supplier: "S", location: "P", order_date: "2026-01-01", currency: "USD", approved: true, sent_on: "2026-01-01", approvals: [] }],
    receipts: [],
    closed_orders: [{
      kind: "purchase", id: "PO-1-10", location: "P", product: "RM", counterparty: "S", po: "PO-1",
      price: 1, ordered_qty: 3, delivered_qty: 3, due_date: "2026-01-05", last_delivery: "2026-01-05", closed_on: "2026-01-05", cancelled: false,
      source_order: { id: "PO-1-10", kind: "purchase", location: "P", product: "RM", qty: 0, ordered_qty: 3, due_date: "2026-01-05", source: "PS1", po: "PO-1", price: 1 },
    }],
    movements: [{ id: "M1", date: "2026-01-05", type: "receipt", location: "P", product: "RM", qty: 3, unit_cost: 80.004, reference: "PO-1-10", counterparty: "S" }],
    supplier_invoices: [{
      id: "SI-1", kind: "invoice", supplier: "S", reference: "V1", date: "2026-01-06", due_date: "2026-02-05",
      currency: "USD", fx_rate: 80.004, delivery_costs: 0, tax: 0, blocks: [], released_by: "", released_on: null, entered_by: "Tester",
      lines: [{ order: "PO-1-10", product: "RM", qty: 3, price: 1 }],
      payments: [
        { date: "2026-01-07", amount: 1, reference: "P1", discount: 0 },
        { date: "2026-01-08", amount: 1, reference: "P2", discount: 0 },
        { date: "2026-01-09", amount: 1, reference: "P3", discount: 0 },
      ],
      return_id: null, cancelled: false, note: "",
    }],
  } as any);
  const fxView = buildAccountingView(fxDs);
  const apBal = fxView.balances.find((b) => b.account === "2100")?.balance ?? 0;
  assert.equal(apBal, 0, "AP 2100 must clear to exactly 0.00 after final settling installment");
  assert.ok(fxView.checks.every((c) => c.ok), JSON.stringify(fxView.checks));
});

test("UX-2 honors legal entity filter and differentiates tally_bank_detail / csv_bank_detail", () => {
  const ds = {
    settings: { planning_start: "2026-01-10", currency: "INR", company_name: "Parent Co" },
    entities: [{ id: "E1", name: "Sub One" }, { id: "E2", name: "Sub Two" }],
    locations: [
      { id: "P1", name: "Plant 1", type: "plant", entity: "E1" },
      { id: "P2", name: "Plant 2", type: "plant", entity: "E2" },
      { id: "S1", name: "Sup 1", type: "supplier" },
      { id: "C1", name: "Cust 1", type: "customer" },
    ],
    products: [{ id: "FG", name: "Widget", type: "FG", price: 100 }],
    finance: { separate_payments: false, tally_company: "Parent Tally", tally_bank_ledgers: { "HDFC-01": "HDFC Current A/c" } },
    invoices: [
      { id: "INV-E1", kind: "invoice", customer: "C1", entity: "E1", date: "2026-01-10", due_date: "2026-02-10", tax_rate: 0, payments: [], lines: [{ product: "FG", qty: 1, price: 100 }] },
      { id: "INV-E2", kind: "invoice", customer: "C1", entity: "E2", date: "2026-01-10", due_date: "2026-02-10", tax_rate: 0, payments: [], lines: [{ product: "FG", qty: 2, price: 100 }] },
    ],
    supplier_invoices: [{
      id: "SI-1", kind: "invoice", supplier: "S1", reference: "R1", date: "2026-01-10", due_date: "2026-02-10",
      currency: "INR", delivery_costs: 0, tax: 0, blocks: [], released_by: "", released_on: null, entered_by: "T",
      lines: [{ order: "PO-1-10", product: "FG", qty: 1, price: 50 }],
      payments: [{ date: "2026-01-10", amount: 50, reference: "UTR1", discount: 0, bank_account: "HDFC-01" }],
      return_id: null, cancelled: false, note: "",
    }],
    purchase_orders: [{ id: "PO-1", kind: "standard", supplier: "S1", location: "P1", order_date: "2026-01-01", currency: "INR", approved: true, sent_on: "2026-01-01", approvals: [] }],
  } as unknown as Dataset;

  // Entity filter keeps only E1 records
  const e1Csv = exportAccounting(ds, "csv", undefined, undefined, "E1");
  assert.match(e1Csv.text, /INV-E1/);
  assert.doesNotMatch(e1Csv.text, /INV-E2/);
  assert.throws(() => exportAccounting(ds, "csv", undefined, undefined, "NOPE"), /Unknown company/);

  // Bank detail exports differ structurally and resolve tally_bank_ledgers
  const plainTally = exportAccounting(ds, "tally", undefined, undefined, "E1");
  const bankTally = exportAccounting(ds, "tally_bank_detail", undefined, undefined, "E1");
  assert.notEqual(bankTally.name, plainTally.name);
  assert.match(bankTally.text, /HDFC Current A\/c/);
  assert.match(bankTally.text, /<BANKALLOCATIONS\.LIST>/);
  assert.doesNotMatch(plainTally.text, /<BANKALLOCATIONS\.LIST>/);

  const bankCsv = exportAccounting(ds, "csv_bank_detail", undefined, undefined, "E1");
  assert.match(bankCsv.text.split("\n")[0], /bank_account,bank_ledger/);
  assert.match(bankCsv.text, /"HDFC-01","HDFC Current A\/c"/);
});

// --------------------------------------------------------------------------- ED-16 & ED-17 (selling.ts)
test("ED-16 refuses later-dated explicit q.orders and splits multi-entity dispatches in toBill", () => {
  const ds = {
    settings: { planning_start: "2026-01-20", currency: "INR" },
    entities: [{ id: "E1", name: "Ent 1" }, { id: "E2", name: "Ent 2" }],
    locations: [
      { id: "P1", name: "P1", type: "plant", entity: "E1" },
      { id: "P2", name: "P2", type: "plant", entity: "E2" },
      { id: "C", name: "Cust", type: "customer" },
    ],
    products: [{ id: "FG", name: "Item", type: "FG", price: 100 }],
    demand: [
      { id: "SO-1/10", kind: "sales_order", location: "C", product: "FG", date: "2026-01-10", qty: 0, ordered_qty: 2, price: 100 },
      { id: "SO-2/10", kind: "sales_order", location: "C", product: "FG", date: "2026-01-15", qty: 0, ordered_qty: 1, price: 100 },
    ],
    closed_orders: [
      { id: "SO-1/10", kind: "sales", location: "C", product: "FG", ordered_qty: 2, delivered_qty: 2, due_date: "2026-01-10", closed_on: "2026-01-10", cancelled: false, price: 100 },
      { id: "SO-2/10", kind: "sales", location: "C", product: "FG", ordered_qty: 1, delivered_qty: 1, due_date: "2026-01-15", closed_on: "2026-01-15", cancelled: false, price: 100 },
    ],
    movements: [
      { id: "M1", date: "2026-01-10", type: "sale", location: "P1", product: "FG", qty: 1, reference: "SO-1/10" },
      { id: "M2", date: "2026-01-10", type: "sale", location: "P2", product: "FG", qty: 1, reference: "SO-1/10" },
      { id: "M3", date: "2026-01-15", type: "sale", location: "P1", product: "FG", qty: 1, reference: "SO-2/10" },
    ],
  } as unknown as Dataset;

  // Same-day, same-order dispatches from E1 (P1) and E2 (P2) stay separate in toBill!
  const bills = toBill(ds).filter((b) => b.order === "SO-1/10");
  assert.equal(bills.length, 2, "must not merge dispatches from different legal entities");

  // Explicit orders containing SO-2/10 (shipped Jan 15) cannot be silently skipped on Jan 10
  const refused = salesAction(ds, { action: "create_invoices", orders: ["SO-1/10", "SO-2/10"], date: "2026-01-10" });
  assert.equal(refused.report.ok, false);
  assert.match(refused.report.message, /SO-2\/10/);

  // Invoicing only SO-1/10 on Jan 10 creates 2 separate invoices (one per entity E1, E2)
  const ok = salesAction(ds, { action: "create_invoices", orders: ["SO-1/10"], date: "2026-01-10" });
  assert.equal(ok.report.ok, true, ok.report.message);
  assert.deepEqual(ok.dataset!.invoices!.map((i) => i.entity).sort(), ["E1", "E2"]);
});

test("ED-17 credit_return uses matched invoice line l.price and keeps all linked credit_notes[]", () => {
  const ds = {
    settings: { planning_start: "2026-01-20", currency: "INR" },
    locations: [{ id: "P", name: "P", type: "plant" }, { id: "C", name: "Cust", type: "customer" }],
    products: [{ id: "FG", name: "Item", type: "FG", price: 100 }],
    sales: { tax_rate: 0 },
    closed_orders: [
      { id: "SO-1/10", kind: "sales", location: "C", product: "FG", ordered_qty: 2, delivered_qty: 2, due_date: "2026-01-10", closed_on: "2026-01-10", cancelled: false, price: 100 },
    ],
    invoices: [
      { id: "INV-1", kind: "invoice", customer: "C", date: "2026-01-10", due_date: "2026-02-10", tax_rate: 0, payments: [], lines: [{ order: "SO-1/10", product: "FG", qty: 1, price: 90 }] },
      { id: "INV-2", kind: "invoice", customer: "C", date: "2026-01-11", due_date: "2026-02-11", tax_rate: 0, payments: [], lines: [{ order: "SO-1/10", product: "FG", qty: 1, price: 110 }] },
    ],
    returns: [{
      id: "RET-1", customer: "C", order: "SO-1/10", product: "FG", qty: 2, price: 100, location: "P",
      created_on: "2026-01-12", received_on: "2026-01-13", received_qty: 2, stock_type: "unrestricted",
      batch: null, movements: [], credit_note: null, reason: "defect", note: "",
    }],
  } as unknown as Dataset;

  const credited = salesAction(ds, { action: "credit_return", id: "RET-1", date: "2026-01-14" });
  assert.equal(credited.report.ok, true, credited.report.message);
  const cns = credited.dataset!.invoices!.filter((i) => i.kind === "credit_note");
  assert.equal(cns.length, 2);
  // Matched invoice line prices: 90 (INV-1) and 110 (INV-2), NOT order line price 100
  assert.deepEqual(cns.map((c) => [c.reference, c.lines[0].price]), [["INV-1", 90], ["INV-2", 110]]);
  const ret = credited.dataset!.returns![0] as any;
  assert.equal(ret.credit_note, cns[0].id);
  assert.deepEqual(ret.credit_notes, [cns[0].id, cns[1].id]);

  // Cancelling the first credit note shifts credit_note pointer to the remaining CN
  const cancelled = salesAction(credited.dataset!, { action: "cancel_invoice", id: cns[0].id, date: "2026-01-15" });
  assert.equal(cancelled.report.ok, true, cancelled.report.message);
  const retAfter = cancelled.dataset!.returns![0] as any;
  assert.equal(retAfter.credit_note, cns[1].id);
  assert.deepEqual(retAfter.credit_notes, [cns[1].id]);
});

// --------------------------------------------------------------------------- ED-18 (buying.ts)
test("ED-18 enter_invoice computes tax per line: the supplier, else the product, else the purchasing settings", () => {
  const ds = {
    settings: { planning_start: "2026-01-10", currency: "INR" },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "S", name: "Vendor", type: "supplier" }],
    vendors: [{ supplier: "S", tax_rate: 0.12 }],
    purchasing: { tax_rate: 0.18 },
    products: [
      { id: "EX", name: "Exempt", type: "RM", tax_rate: 0 },
      { id: "HI", name: "High", type: "RM", tax_rate: 0.18 },
      { id: "DEF", name: "Default", type: "RM" },
    ],
    purchase_orders: [{ id: "PO-1", kind: "standard", supplier: "S", location: "P", order_date: "2026-01-01", currency: "INR", approved: true, sent_on: "2026-01-01", approvals: [] }],
    receipts: [
      { id: "PO-1-10", kind: "purchase", po: "PO-1", location: "P", product: "EX", qty: 0, ordered_qty: 1, due_date: "2026-01-05", price: 100 },
      { id: "PO-1-20", kind: "purchase", po: "PO-1", location: "P", product: "HI", qty: 0, ordered_qty: 1, due_date: "2026-01-05", price: 100 },
      { id: "PO-1-30", kind: "purchase", po: "PO-1", location: "P", product: "DEF", qty: 0, ordered_qty: 1, due_date: "2026-01-05", price: 100 },
    ],
    movements: [
      { id: "M1", date: "2026-01-05", type: "receipt", location: "P", product: "EX", qty: 1, unit_cost: 100, reference: "PO-1-10", counterparty: "S" },
      { id: "M2", date: "2026-01-05", type: "receipt", location: "P", product: "HI", qty: 1, unit_cost: 100, reference: "PO-1-20", counterparty: "S" },
      { id: "M3", date: "2026-01-05", type: "receipt", location: "P", product: "DEF", qty: 1, unit_cost: 100, reference: "PO-1-30", counterparty: "S" },
    ],
  } as unknown as Dataset;

  // The supplier's own 12% counts for the whole bill, as its form says: 300 of goods and 50 of freight, 350 * 12% = 42
  const resInv = purchasingAction(ds, {
    action: "enter_invoice", date: "2026-01-06", delivery_costs: 50,
    lines: [{ id: "PO-1-10", qty: 1 }, { id: "PO-1-20", qty: 1 }, { id: "PO-1-30", qty: 1 }],
  });
  assert.equal(resInv.report.ok, true, resInv.report.message);
  assert.equal(resInv.dataset!.supplier_invoices![0].tax, 42);
  // Without a rate of its own, by product: EX 0% = 0; HI 18% = 18; DEF has none, so the settings' 18% = 18; freight 50 * 18% = 9 -> 45
  const plain = purchasingAction({ ...ds, vendors: [{ supplier: "S" }] } as unknown as Dataset, {
    action: "enter_invoice", date: "2026-01-06", delivery_costs: 50,
    lines: [{ id: "PO-1-10", qty: 1 }, { id: "PO-1-20", qty: 1 }, { id: "PO-1-30", qty: 1 }],
  });
  assert.equal(plain.dataset!.supplier_invoices![0].tax, 45);
});

// --------------------------------------------------------------------------- ED-20 & ED-42 (analytics.ts)
test("ED-20 cashflow timing parses '2/10 Net 30' as 30 days and resolves payment_terms table IDs", () => {
  const ds = std({
    settings: { planning_start: "2027-01-04", horizon_days: 60, currency: "INR" },
    payment_terms: [{ id: "PT60", name: "Net 60", net_days: 45, discount: 0, discount_days: 0 }],
    customers: [{ customer: "C1", payment_terms: "2/10 Net 30" }, { customer: "C2", payment_terms: "PT60" }],
    locations: [
      { id: "P", name: "P", type: "plant" },
      { id: "SUP", name: "Supplier", type: "supplier" },
      { id: "C1", name: "Cust 1", type: "customer" },
      { id: "C2", name: "Cust 2", type: "customer" },
    ],
    products: [{ id: "FG", name: "FG", type: "FG", price: 100, standard_cost: 50 }],
    demand: [
      dem(1, "2027-01-04", { id: "O1", location: "C1" }), // collected 2027-02-03 (30d, NOT 2d!)
      dem(1, "2027-01-04", { id: "O2", location: "C2" }), // collected 2027-02-18 (45d from PT60 table!)
    ],
    lanes: [
      { id: "L1", origin: "P", destination: "C1", modes: [{ mode: "road", transit_days: 0 }] },
      { id: "L2", origin: "P", destination: "C2", modes: [{ mode: "road", transit_days: 0 }] },
    ],
  });
  const fin = runFinance(ds);
  const receiptWeeks = fin.cash!.weeks.filter((w) => (w.by.orders ?? 0) > 0).map((w) => w.start);
  // Week 0 starts 2027-01-04; 2027-02-03 falls in week 4 (2027-02-01..07); 2027-02-18 falls in week 6 (2027-02-15..21)
  assert.deepEqual(receiptWeeks, ["2027-02-01", "2027-02-15"]);
});

test("ED-42 supplier_out resolves PO and source IDs, FX chip is case-insensitive, customer_price skips null, StrategyAdvisor avoids cycle poison", () => {
  const ds = std({
    settings: { planning_start: START, horizon_days: 60, currency: "INR", fx_rates: { usd: 80 } },
    purchasing_sources: [buy({ id: "PS-ALPHA", supplier: "S", location: "P", product: "FG", price: 10, currency: "usd" })],
    purchase_orders: [{ id: "PO-ALPHA", kind: "standard", supplier: "S", location: "P", order_date: START, currency: "usd", approved: true, sent_on: START, approvals: [] }],
    receipts: [
      { id: "R-BY-SRC", kind: "purchase", location: "P", product: "FG", qty: 10, due_date: "2027-01-10", source: "PS-ALPHA" },
      { id: "R-BY-PO", kind: "purchase", location: "P", product: "FG", qty: 10, due_date: "2027-01-12", po: "PO-ALPHA", source: "LEGACY" },
    ],
    customer_prices: [{ customer: "C", product: "FG", price: null, discount: 0.1, scales: [{ from_qty: 10, price: 80 }] }],
  } as any);

  const out = applyWhatIfChips(ds, [
    { kind: "supplier_out", supplier: "S" },
    { kind: "fx", currency: "USD", pct: 10 },
    { kind: "customer_price", customer: "C", pct: 25 },
  ]);
  assert.equal(out.receipts!.length, 0, "both PS-ALPHA and PO-ALPHA receipts for supplier S must be removed");
  near(out.settings!.fx_rates!.usd, 88, 1e-6, "case-insensitive fx rate update");
  assert.equal((out.customer_prices![0] as any).price, null, "null customer_price must remain null");
  assert.equal((out.customer_prices![0] as any).scales[0].price, 100);

  // Strategy advisor with delimiter '|' in IDs and a BOM cycle must not throw or poison memo
  const cyc = base({
    locations: [{ id: "P|1", name: "Plant", type: "plant" }, { id: "C|1", name: "Cust", type: "customer" }],
    products: [{ id: "A|1", name: "A", type: "FG", customer_wait_days: 5 }, { id: "B|1", name: "B", type: "SEMI" }],
    location_products: [{ location: "P|1", product: "A|1", strategy: "MTO" }, { location: "P|1", product: "B|1" }],
    production_sources: [
      { id: "MK-A", location: "P|1", product: "A|1", fixed_lead_time_workdays: 3, components: [{ product: "B|1", qty: 1 }] },
      { id: "MK-B", location: "P|1", product: "B|1", fixed_lead_time_workdays: 4, components: [{ product: "A|1", qty: 1 }] },
    ],
    lanes: [{ id: "L", origin: "P|1", destination: "C|1", modes: [{ mode: "road", transit_days: 1 }] }],
    demand: [{ id: "D1", kind: "sales_order", location: "C|1", product: "A|1", date: "2027-01-10", qty: 5 }],
  } as any);
  const adv = runStrategyAdvisor(cyc);
  assert.equal(adv.rows.length, 1);
  assert.ok(adv.rows[0].scratch_days >= 8, `expected cycle-safe scratch days >= 8, got ${adv.rows[0].scratch_days}`);
});

// --------------------------------------------------------------------------- ED-21 & ED-45 (tower.ts, buyingview.ts)
test("ED-21 cancelled-short orders fail OTIF and supplier reliability; ED-45 merges partial targets and fixes cash_to_cash denominator", () => {
  const ds = std({
    tower: { targets: { otif_confirmed: 0.99 } },
    closed_orders: [
      { id: "S-OK", kind: "sales", location: "C", product: "FG", ordered_qty: 10, delivered_qty: 10, due_date: "2026-12-21", promised_date: "2026-12-21", last_delivery: "2026-12-21", closed_on: "2026-12-21", cancelled: false },
      { id: "S-SHORT-CXL", kind: "sales", location: "C", product: "FG", ordered_qty: 10, delivered_qty: 4, due_date: "2026-12-21", promised_date: "2026-12-21", last_delivery: "2026-12-21", closed_on: "2026-12-21", cancelled: true },
      { id: "S-ZERO-CXL", kind: "sales", location: "C", product: "FG", ordered_qty: 10, delivered_qty: 0, due_date: "2026-12-21", promised_date: "2026-12-21", last_delivery: null, closed_on: "2026-12-21", cancelled: true },
      { id: "P-SHORT-CXL", kind: "purchase", location: "P", product: "FG", counterparty: "S", ordered_qty: 10, delivered_qty: 3, due_date: "2026-12-21", last_delivery: "2026-12-21", closed_on: "2026-12-21", cancelled: true },
    ],
  } as any);
  const tw = runTower(ds);
  const k = (id: string) => tw.kpis.find((x) => x.id === id)!;
  // S-ZERO-CXL excluded from denominator; S-SHORT-CXL fails inFull -> 1/2 = 0.5
  assert.equal(k("otif_requested").value, 0.5);
  assert.equal(k("otif_confirmed").value, 0.5);
  assert.equal(k("supplier_reliability").value, 0);
  // Partial target override preserves default targets for other KPIs
  assert.equal(k("otif_confirmed").target, 0.99);
  assert.equal(k("otif_requested").target, 0.9);
  // cash_to_cash must not put DPO in denominator
  assert.equal(k("cash_to_cash").denominator, 0);
});

test("ED-45 buyingview requisitions[].value includes duty_rate matching choices[].value", () => {
  const ds = std({
    demand: [dem(10, "2027-01-20")],
    purchasing_sources: [buy({ price: 100, duty_rate: 0.15, lead_time_days: 5 })],
  });
  const req = runPurchasing(ds).requisitions[0];
  // 10 * 100 * 1.15 = 1150
  assert.equal(req.value, 1150);
  assert.equal(req.choices[0].value, 1150);
});

// --------------------------------------------------------------------------- BS-3, BS-7, ED-39, ED-44 (portal.ts, buying.ts)
test("BS-3 portal.respond rejects price overrides and non-finite numbers; buying.confirmLines rejects Infinity price", () => {
  const ds = {
    settings: { planning_start: "2026-01-10", currency: "INR" },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "S", name: "Acme", type: "supplier" }],
    products: [{ id: "RM", name: "Steel", type: "RM" }],
    purchase_orders: [{ id: "PO-1", kind: "standard", supplier: "S", location: "P", order_date: "2026-01-01", currency: "INR", approved: true, sent_on: "2026-01-02", approvals: [] }],
    receipts: [{ id: "PO-1-10", kind: "purchase", po: "PO-1", location: "P", product: "RM", qty: 10, ordered_qty: 10, due_date: "2026-01-20", price: 10 }],
  } as unknown as Dataset;

  assert.throws(
    () => applyPortalAction(ds, { action: "respond", supplier: "S", lines: [{ order: "PO-1-10", qty: 10, price: 99999 } as any] }),
    /price/,
  );
  assert.throws(
    () => applyPortalAction(ds, { action: "respond", supplier: "S", lines: [{ order: "PO-1-10", qty: Infinity }] }),
    /finite/,
  );
  assert.throws(
    () => confirmLines(ds, "PO-1", [{ id: "PO-1-10", price: Infinity }]),
    /finite/,
  );
  // Valid confirmation works and leaves price untouched
  const ok = applyPortalAction(ds, { action: "respond", supplier: "S", lines: [{ order: "PO-1-10", qty: 10, date: "2026-01-22" }] });
  assert.equal(ok.dataset.receipts![0].price, 10);
  assert.equal(ok.dataset.receipts![0].confirmed_date, "2026-01-22");
});

test("BS-7 readXml scans 200k unclosed comment, PI, and CDATA in linear time and ED-39 rejects invalid dates", () => {
  const ds = {
    settings: { planning_start: "2026-01-10", currency: "INR" },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "S", name: "Acme", type: "supplier" }],
    products: [{ id: "RM", name: "Steel", type: "RM" }],
    purchase_orders: [{ id: "PO-1", kind: "standard", supplier: "S", location: "P", order_date: "2026-01-01", currency: "KWD", approved: true, sent_on: "2026-01-02", approvals: [] }],
    receipts: [{ id: "PO-1-10", kind: "purchase", po: "PO-1", location: "P", product: "RM", qty: 1, ordered_qty: 1, due_date: "2026-01-20", price: 1.234 }],
  } as unknown as Dataset;

  for (const prefix of ["<!--", "<?", "<![CDATA["]) {
    const payload = prefix + "a".repeat(200_000);
    const t0 = performance.now();
    assert.throws(() => applyPortalAction(ds, { action: "message", xml: payload }), /well-formed/);
    const dt = performance.now() - t0;
    assert.ok(dt < 200, `expected linear rejection for ${prefix}, took ${dt.toFixed(1)} ms`);
  }

  // Valid UBL OrderResponse with namespace, comment, and CDATA parses cleanly
  const xml = `<!-- ok --><?xml version="1.0"?><or:OrderResponse xmlns:or="urn:x"><cbc:ID><![CDATA[RSP-1]]></cbc:ID><cac:OrderLine><cac:OrderLineReference><cbc:LineID>PO-1-10</cbc:LineID></cac:OrderLineReference><cac:LineItem><cbc:Quantity>1</cbc:Quantity><cac:Delivery><cac:PromisedDeliveryPeriod><cbc:EndDate>2026-01-25</cbc:EndDate></cac:PromisedDeliveryPeriod></cac:Delivery></cac:LineItem></cac:OrderLine></or:OrderResponse>`;
  const parsed = applyPortalAction(ds, { action: "message", supplier: "S", xml });
  assert.equal(parsed.dataset.receipts![0].confirmed_date, "2026-01-25");

  // ED-39: strict calendar date rejects Feb 30
  assert.throws(
    () => applyPortalAction(ds, { action: "dispatch", supplier: "S", shipped_on: "2026-02-30", lines: [{ order: "PO-1-10", qty: 1 }] }),
    /date/,
  );

  // ED-44: buildPortalView reports single PO currency (KWD) and UBL XML preserves 3 decimals (1.234)
  assert.equal(buildPortalView(ds, "S").currency, "KWD");
  const ubl = generateUblOrderXml(ds, "PO-1");
  assert.match(ubl, /<cbc:LineExtensionAmount currencyID="KWD">1\.234<\/cbc:LineExtensionAmount>/);
  assert.match(ubl, /<cbc:PayableAmount currencyID="KWD">1\.234<\/cbc:PayableAmount>/);
});

test("ED-44 receiveNotice/cancelNotice enforce supplier ownership and sendBack preserves zero unit_cost", () => {
  const ds = {
    settings: { planning_start: "2026-01-10", currency: "INR" },
    locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "S1", name: "Sup 1", type: "supplier" }, { id: "S2", name: "Sup 2", type: "supplier" }],
    products: [{ id: "RM", name: "Free Sample", type: "RM" }],
    location_products: [{ location: "P", product: "RM", on_hand: 5 }],
    purchase_orders: [{ id: "PO-1", kind: "standard", supplier: "S1", location: "P", order_date: "2026-01-01", currency: "INR", approved: true, sent_on: "2026-01-02", approvals: [] }],
    receipts: [{ id: "PO-1-10", kind: "purchase", po: "PO-1", location: "P", product: "RM", qty: 5, ordered_qty: 10, due_date: "2026-01-20", price: 0 }],
    movements: [{ id: "M1", date: "2026-01-05", type: "receipt", location: "P", product: "RM", qty: 5, unit_cost: 0, reference: "PO-1-10", counterparty: "S1" }],
    shipping_notices: [{
      id: "ASN-00001", supplier: "S1", reference: "D1", shipped_on: "2026-01-06", arrives_on: "2026-01-10",
      lines: [{ order: "PO-1-10", product: "RM", qty: 5 }], source: "portal", received_on: null, cancelled: false, note: "",
    }],
  } as unknown as Dataset;

  assert.throws(() => applyPortalAction(ds, { action: "cancel_notice", supplier: "S2", notice: "ASN-00001" }), /another supplier/);
  assert.throws(() => applyPortalAction(ds, { action: "receive_notice", supplier: "S2", notice: "ASN-00001" }), /another supplier/);

  const copy = structuredClone(ds);
  const ret = sendBack(copy, { order: "PO-1-10", qty: 2 }, { day: "2026-01-09", reason: "sample return", replace: false, stock_type: "unrestricted" });
  const move = copy.movements!.find((m) => m.id === ret.movements[0])!;
  assert.equal(move.unit_cost, 0, "zero-price return must record explicit unit_cost: 0");
});

// Keep fixtures imported used cleanly
void res;
void route;
