import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildMsmeDigest, buildWhatsAppInvoiceMessage } from "../scp/web/src/lib/msmeModel";
import {
  buildMsmeDataset,
  parsePastedProducts,
  STARTER_FACTORY_PRODUCTS,
} from "../scp/web/src/lib/msmeOnboarding";
import { invoiceDocument } from "../scp/web/src/lib/sodoc";
import {
  exportAccounting,
  exportAccountingTallyXml,
  exportGstr1Csv,
  salesAction,
} from "../server/engine/commercial";
import { runSales } from "../server/engine/planning";
import {
  getMailSetup,
  isSmtpConfigured,
  normalizeShopifyOrders,
  parseTallyXmlImport,
} from "../server/engine/connectors";
import { validateDataset, runPlan } from "../server/engine/core";

describe("Sections 1-4 End-to-End MSME & Billing Suite", () => {
  const sampleInput = {
    companyName: "Deccan Appliances Pvt Ltd",
    currency: "INR",
    region: "Maharashtra",
    taxId: "27AABCD4321K1Z5",
    gstRatePct: 18,
    plantName: "Pune Plant",
    customerName: "Western Trade Distributors",
    customerRegion: "Maharashtra",
    customerTaxId: "27AAECW8891M1Z2",
    planningStart: "2026-04-06",
    products: STARTER_FACTORY_PRODUCTS,
  };

  it("Section 3: parsePastedProducts handles Excel TSV and CSV rows cleanly", () => {
    const tsv = [
      "SKU\tName\tType\tPrice\tCost\tStock\tWeekly Sales\tLead Days\tSupplier",
      "FG-BOT-1L\tSteel Bottle 1L\tfinished\t450\t240\t300\t120\t2\tIn-house Plant",
      "RM-SS-304\t304 Steel Sheet\traw\t0\t140\t200\t0\t10\tJindal Metals",
    ].join("\n");
    const parsed = parsePastedProducts(tsv);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].sku, "FG-BOT-1L");
    assert.equal(parsed[0].kind, "finished");
    assert.equal(parsed[0].sellingPrice, 450);
    assert.equal(parsed[1].kind, "raw");
    assert.equal(parsed[1].supplierName, "Jindal Metals");

    const csv = "FG-CUP,Steel Cup,finished,180,90,400,80,1,In-house";
    const parsedCsv = parsePastedProducts(csv);
    assert.equal(parsedCsv.length, 1);
    assert.equal(parsedCsv[0].sku, "FG-CUP");
  });

  it("Section 3: buildMsmeDataset generates a valid dataset with 0 blocking errors and live MRP orders", () => {
    const ds = buildMsmeDataset(sampleInput);
    const val = validateDataset(ds as any);
    assert.equal(val.blocking, false, `Unexpected blocking errors: ${JSON.stringify(val.issues)}`);

    const plan = runPlan(ds as any);
    assert.equal(plan.ok, true);
    assert.ok(plan.orders.length > 0, "Expected live planned purchase/production orders");
  });

  it("Section 1: buildMsmeDigest translates live plan & sales into plain-English daily actions", () => {
    const ds = buildMsmeDataset(sampleInput);
    const plan = runPlan(ds as any);
    const sales = runSales(ds as any);
    const digest = buildMsmeDigest(ds, plan as any, sales as any, null, null);

    assert.equal(digest.companyName, "Deccan Appliances Pvt Ltd");
    assert.equal(digest.currency, "INR");
    assert.ok(digest.ordersOnTimePct !== null);
    assert.ok(digest.buysThisWeek.length > 0, "Expected urgent raw material buys");
    assert.ok(digest.makesThisWeek.length > 0, "Expected production batches to make");
    assert.ok(digest.openOrdersCount >= 3, "Expected initial customer sales orders");
  });

  it("Section 2: Quick GST Invoice auto-detects CGST+SGST vs IGST, renders Bank/UPI HTML, Tally Prime XML & GSTR-1 CSV", () => {
    const ds = buildMsmeDataset(sampleInput);

    // 1. Direct MSME Quick Invoice (intra-state Maharashtra -> Maharashtra => cgst_sgst)
    const invRes = salesAction(ds as any, {
      action: "create_invoices",
      customer: "CUST-MAIN",
      date: "2026-04-08",
      note: "PO #99",
      lines: [
        { product: "FG-MIXER-500", qty: 10, price: 2450 },
        { product: "FG-KETTLE-15", qty: 5, price: 1290 },
      ],
    } as any);
    assert.ok(invRes.dataset.invoices && invRes.dataset.invoices.length === 1);
    const createdInv = invRes.dataset.invoices[0];
    assert.equal(createdInv.tax_split, "cgst_sgst");

    // 2. Printable invoice HTML includes Bank & UPI details
    const html = invoiceDocument(createdInv as any, invRes.dataset as any, {
      bankName: "HDFC Bank",
      accountNo: "50200012345678",
      ifsc: "HDFC0000142",
      upiId: "deccan@okhdfcbank",
      footerNote: "Goods once sold are subject to Pune jurisdiction.",
    });
    assert.ok(html.includes("Tax Invoice"));
    assert.ok(html.includes("HDFC Bank"));
    assert.ok(html.includes("deccan@okhdfcbank"));
    assert.ok(html.includes("CGST"));
    assert.ok(html.includes("SGST"));

    // 3. WhatsApp share text includes UPI & Bank info
    const sv = runSales(invRes.dataset as any);
    const waText = buildWhatsAppInvoiceMessage(sv.invoices[0] as any, invRes.dataset as any, {
      bankName: "HDFC Bank",
      accountNo: "50200012345678",
      ifsc: "HDFC0000142",
      upiId: "deccan@okhdfcbank",
      footerNote: "",
    });
    assert.ok(waText.includes("deccan@okhdfcbank"));
    assert.ok(waText.includes(createdInv.id));

    // 4. Genuine Tally Prime <ENVELOPE> XML export
    const tally = exportAccountingTallyXml(invRes.dataset as any);
    assert.ok(tally.name.endsWith(".xml"));
    assert.ok(tally.text.includes("<ENVELOPE>"));
    assert.ok(tally.text.includes("<VOUCHER"));
    assert.ok(tally.text.includes("<ALLLEDGERENTRIES.LIST>"));
    assert.ok(tally.text.includes("<ISDEEMEDPOSITIVE>"));

    // 5. Indian GST GSTR-1 Sales Register CSV
    const gstr1 = exportGstr1Csv(invRes.dataset as any);
    assert.ok(gstr1.name.includes("gstr1"));
    assert.ok(gstr1.text.includes("gstin,customer_name,invoice_no"));
    assert.ok(gstr1.text.includes("cgst,sgst,igst"));
    assert.ok(gstr1.text.includes("27AAECW8891M1Z2"));
    assert.ok(gstr1.text.includes(createdInv.id));

    // 6. exportAccounting dispatcher supports tally, gstr1, csv
    const dispatched = exportAccounting(invRes.dataset as any, "gstr1");
    assert.equal(dispatched.name, gstr1.name);
  });

  it("Section 4: Tally XML parser, Shopify order normalizer, and honest SMTP preview mode", () => {
    const stockXml = `
      <ENVELOPE>
        <STOCKITEM NAME="500W Copper Motor">
          <CLOSINGBALANCE>120 EA</CLOSINGBALANCE>
        </STOCKITEM>
      </ENVELOPE>`;
    const stockParsed = parseTallyXmlImport(stockXml);
    assert.equal(stockParsed.kind, "stock");
    assert.equal(stockParsed.rows.length, 1);
    assert.equal(stockParsed.rows[0].product, "500W Copper Motor");
    assert.equal(stockParsed.rows[0].on_hand, 120);

    const voucherXml = `
      <ENVELOPE>
        <VOUCHER VCHTYPE="Sales">
          <VOUCHERNUMBER>SAL-101</VOUCHERNUMBER>
          <DATE>20260408</DATE>
          <PARTYLEDGERNAME>Western Trade Distributors</PARTYLEDGERNAME>
          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>FG-MIXER-500</STOCKITEMNAME>
            <BILLEDQTY>15 EA</BILLEDQTY>
            <RATE>2450.00/EA</RATE>
          </ALLINVENTORYENTRIES.LIST>
        </VOUCHER>
      </ENVELOPE>`;
    const orderParsed = parseTallyXmlImport(voucherXml);
    assert.equal(orderParsed.kind, "orders");
    assert.equal(orderParsed.rows.length, 1);
    assert.equal(orderParsed.rows[0].product, "FG-MIXER-500");
    assert.equal(orderParsed.rows[0].qty, 15);
    assert.equal(orderParsed.rows[0].date, "2026-04-08");

    const shopifyPayload = {
      orders: [
        {
          id: 9001,
          name: "#1042",
          created_at: "2026-04-08T10:00:00Z",
          customer: { first_name: "Asha", last_name: "Patel" },
          line_items: [{ sku: "FG-KETTLE-15", quantity: 4, price: "1290.00" }],
        },
      ],
    };
    const shopifyRows = normalizeShopifyOrders(shopifyPayload);
    assert.equal(shopifyRows.length, 1);
    assert.equal(shopifyRows[0].product, "FG-KETTLE-15");
    assert.equal(shopifyRows[0].qty, 4);
    assert.equal(shopifyRows[0].price, 1290);

    // Honest SMTP status when SMTP_HOST is not configured
    if (!process.env.SMTP_HOST) {
      assert.equal(isSmtpConfigured(), false);
      assert.equal(getMailSetup("nonexistent-company-id"), null);
    }
  });
});
