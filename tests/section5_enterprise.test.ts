import assert from "node:assert/strict";
import test from "node:test";
import { getExample, listExamples } from "../server/examples.ts";
import { validateDataset } from "../server/engine/core.ts";
import { postActual } from "../server/engine/execution.ts";
import { runActuals } from "../server/engine/planning.ts";
import { buildQmView, createQmLot, recordQmDecision, toggleProductInspection } from "../server/engine/quality.ts";
import { buildVariantsView, commitVariantOrder, configureVariant } from "../server/engine/variants.ts";
import { exportAccounting, exportEinvoiceJson } from "../server/engine/commercial.ts";
import { salesAction } from "../server/engine/selling.ts";

function loadSampleDataset() {
  const examples = listExamples();
  for (const ex of examples) {
    const ds = getExample(ex.name);
    if (ds && (ds.receipts?.length ?? 0) > 0 && (ds.production_sources?.length ?? 0) > 0) {
      return ds;
    }
  }
  const first = examples[0];
  const ds = first ? getExample(first.name) : null;
  assert.ok(ds, "at least one example dataset should load");
  return ds;
}

test("Section 5A: QM auto-spawns inspection lot on receipt when inspect_on_receipt is enabled", () => {
  const base = loadSampleDataset();
  const openRec = (base.receipts ?? [])[0];
  assert.ok(openRec, "sample dataset should have at least one open receipt");

  // Enable inspect_on_receipt on the received product
  const toggled = toggleProductInspection(base, openRec.product, true);
  assert.equal(toggled.ok, true);
  assert.ok(toggled.view.inspect_enabled_products.includes(openRec.product));

  // Receive the order via postActual -> should automatically create a QM inspection lot
  const qtyToReceive = Math.min(20, openRec.qty);
  const received = postActual(toggled.dataset, { action: "receive", order: openRec.id, qty: qtyToReceive });
  assert.equal(received.report.ok, true);
  assert.match(received.report.message, /Held in QM Lot QL-/i);

  const qmView = buildQmView(received.dataset!);
  assert.equal(qmView.kpis.open_lots, 1);
  assert.equal(qmView.lots[0].order_ref, openRec.id);
  assert.equal(qmView.lots[0].remaining_qty, qtyToReceive);

  // Verify runActuals reflects quality inspection hold in stock ledger
  const actuals = runActuals(received.dataset!);
  const row = actuals.stock.find((s) => s.location === openRec.location && s.product === openRec.product);
  assert.ok(row, "stock row should exist");
  assert.equal(row.quality, qtyToReceive);
  assert.equal(row.planning_stock, row.unrestricted);
});

test("Section 5A: QM split Usage Decision posts Pass, Rework (spawns RWK WO), Scrap, and Return movements", () => {
  const base = loadSampleDataset();
  const loc = (base.locations ?? []).find((l) => l.type === "plant") ?? base.locations[0];
  const prod = (base.products ?? []).find((p) => p.type === "FG") ?? base.products[0];

  const created = createQmLot(base, {
    location: loc.id,
    product: prod.id,
    qty: 100,
    origin: "production_receipt",
    order_ref: "WO-TEST-99",
    add_stock: true,
  });
  assert.equal(created.ok, true);
  assert.ok(created.lot);
  const lotId = created.lot!.id;

  const decided = recordQmDecision(created.dataset, {
    lot_id: lotId,
    pass_qty: 70,
    rework_qty: 15,
    scrap_qty: 10,
    return_qty: 5,
    defect_code: "DIM-OOT",
    inspector: "A. Kulkarni",
  });
  assert.equal(decided.ok, true);
  assert.equal(decided.lot?.status, "closed");
  assert.equal(decided.lot?.remaining_qty, 0);
  assert.equal(decided.lot?.passed_qty, 70);
  assert.equal(decided.lot?.rework_qty, 15);
  assert.equal(decided.lot?.scrapped_qty, 10);
  assert.equal(decided.lot?.returned_qty, 5);
  assert.ok(decided.rework_order_id?.startsWith("RWK-"), "Rework decision should spawn firm RWK production order");

  // Rework order exists in receipts
  const rwk = (decided.dataset.receipts ?? []).find((r) => r.id === decided.rework_order_id);
  assert.ok(rwk && rwk.kind === "production" && rwk.qty === 15);

  // Scrap movement recorded
  const scrapMov = (decided.dataset.movements ?? []).find((m) => m.type === "scrap" && m.reference === lotId);
  assert.ok(scrapMov && scrapMov.qty === 10);

  // KPIs & Pareto
  assert.equal(decided.view.kpis.first_pass_yield_pct, 70);
  assert.equal(decided.view.kpis.scrap_rate_pct, 10);
  assert.equal(decided.view.defect_pareto[0]?.code, "DIM-OOT");
  assert.equal(decided.view.defect_pareto[0]?.qty, 30);
});

test("Section 5B: Configurable Product Variants (Super-BOM) explodes BOM, checks ATP, and books valid MTO sales order", () => {
  const base = loadSampleDataset();
  const view = buildVariantsView(base);
  assert.ok(view.models.length > 0, "should infer configurable models from FG production sources");
  assert.ok(view.customers.length > 0, "should list customers");

  const model = view.models[0];
  const selections = { grade: "hd", finish: "coat", pack: "custom" };
  const cfg = configureVariant(base, { model_id: model.id, selections, qty: 20 });
  assert.equal(cfg.ok, true);
  assert.ok(cfg.variant_sku.includes("-CFG-HD-CTD-OEM"));
  assert.ok(cfg.unit_price > model.base_price, "upgrades should increase selling price");
  assert.ok(cfg.gross_margin_pct > 0, "gross margin should be positive");
  assert.ok(cfg.bom_lines.length > 0, "Super-BOM should explode component lines");

  const booked = commitVariantOrder(base, {
    model_id: model.id,
    selections,
    qty: 20,
    customer: view.customers[0].id,
    note: "Export customer trial batch",
  });
  assert.equal(booked.ok, true);
  assert.ok(booked.order_id?.startsWith("CTO-"));
  assert.equal(booked.variant_sku, cfg.variant_sku);

  // Variant SKU, MTO LP, Production Source, and Sales Order all exist and pass dataset validation cleanly
  assert.ok((booked.dataset.products ?? []).some((p) => p.id === cfg.variant_sku));
  assert.ok((booked.dataset.production_sources ?? []).some((ps) => ps.product === cfg.variant_sku));
  assert.ok((booked.dataset.demand ?? []).some((d) => d.id === booked.order_id && d.kind === "sales_order"));

  const validation = validateDataset(booked.dataset);
  const errors = validation.issues.filter((i) => i.severity === "error");
  assert.equal(errors.length, 0, `Committed variant dataset should have 0 blocking validation errors, got: ${JSON.stringify(errors)}`);
});

test("Section 5C: GST E-Invoice (NIC IRP v1.1 JSON) export generates valid structured invoices", () => {
  const base = loadSampleDataset();
  const cust = (base.locations ?? []).find((l) => l.type === "customer")!;
  const prod = (base.products ?? []).find((p) => p.type === "FG") ?? base.products[0];

  Object.assign(base.settings, { company_name: "Kaveri", company_tax_id: "27AAJCK4821M1Z3", company_address: "1 Mill Road, Pune 411001" });
  Object.assign(cust, { tax_id: "24AABCT2222E1Z8", address: "9 Ring Road, Ahmedabad 380001" });
  Object.assign(prod, { hsn_code: "8509" });
  // Ensure there is at least one invoice
  const issued = salesAction(base, {
    action: "create_invoices",
    customer: cust.id,
    lines: [{ product: prod.id, qty: 10, price: 1200 }],
  } as Parameters<typeof salesAction>[1]);
  const dsWithInv = issued.dataset ?? base;

  const out = exportAccounting(dsWithInv, "einvoice");
  assert.ok(out.name.endsWith(".json"), "E-Invoice export should have .json filename");
  const parsed = JSON.parse(out.text) as Array<Record<string, any>>;
  assert.ok(Array.isArray(parsed) && parsed.length >= 1, "should contain at least one IRP v1.1 invoice");

  const inv = parsed[parsed.length - 1];
  assert.equal(inv.Version, "1.1");
  assert.equal(inv.TranDtls.TaxSch, "GST");
  assert.ok(inv.DocDtls.No && inv.DocDtls.Dt);
  assert.ok(inv.SellerDtls.Gstin && inv.BuyerDtls.LglNm);
  assert.ok(Array.isArray(inv.ItemList) && inv.ItemList.length >= 1);
  assert.ok(inv.ValDtls.TotInvVal >= inv.ValDtls.AssVal);
  // Direct helper matches dispatcher
  assert.equal(exportEinvoiceJson(dsWithInv).text, out.text);
});
