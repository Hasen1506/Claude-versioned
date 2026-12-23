/** The files that go to a tax office: worked by hand, and never made with a field nobody entered. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { exportEinvoiceJson, exportGstr1Csv } from "../../server/engine/commercial.ts";
import type { Dataset } from "../../server/types.ts";

const company = (over: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) => ({
  settings: { planning_start: "2027-01-04", currency: "INR", company_name: "Asha Pumps", company_tax_id: "24AABCA1111D1Z5", company_region: "Gujarat", company_address: "4 Mill Road\nRajkot 360 001", ...settings },
  locations: [
    { id: "NEAR", name: "Near Traders", type: "customer", tax_id: "24AABCT2222E1Z8", region: "Gujarat", address: "9 Ring Road, Ahmedabad 380001" },
    { id: "FAR", name: "Far Stores", type: "customer", tax_id: "27AAECW8891M1Z2", region: "Maharashtra", address: "2 Link Road, Mumbai 400001" },
    { id: "WALKIN", name: "Walk-in", type: "customer" },
  ],
  products: [{ id: "P", name: "Pump", base_uom: "EA", hsn_code: "8413" }, { id: "Q", name: "Oil", base_uom: "KG", hsn_code: "2710" }],
  invoices: [
    { id: "INV-1", kind: "invoice", customer: "NEAR", date: "2027-01-04", due_date: "2027-02-03", tax_split: "cgst_sgst", tax_rate: 0.18, payments: [],
      lines: [{ product: "P", qty: 3, price: 33.35 }, { product: "Q", qty: 2, price: 50, tax_rate: 0.05 }] },
    { id: "INV-2", kind: "invoice", customer: "FAR", date: "2027-01-05", due_date: "2027-02-04", tax_split: "igst", tax_rate: 0.18, payments: [], lines: [{ product: "P", qty: 1, price: 100 }] },
    { id: "INV-3", kind: "invoice", customer: "WALKIN", date: "2027-01-05", due_date: "2027-01-05", tax_split: "igst", tax_rate: 0.18, payments: [], lines: [{ product: "P", qty: 1, price: 100 }] },
  ],
  ...over,
}) as unknown as Dataset;

test("TAX-01 the e-invoice file carries the company's own data and hand-worked tax", () => {
  // INV-1: 3 x 33.35 = 100.05 at 18% = 18.009 -> 18.01, halves 9.01 (9.005 up) and 9.00; 2 x 50 = 100 at 5% = 5, halves 2.50.
  //   Taxable 200.05, CGST 9.01 + 2.50 = 11.51, SGST 11.50, total 223.06.
  // INV-2 crosses a state line: 100 at 18% = 18 IGST, total 118. INV-3 has no GSTIN: no e-invoice for it.
  const out = JSON.parse(exportEinvoiceJson(company()).text);
  assert.deepEqual(out.map((x: any) => x.DocDtls.No), ["INV-1", "INV-2"]);
  assert.deepEqual(out[0].ValDtls, { AssVal: 200.05, CgstVal: 11.51, SgstVal: 11.5, IgstVal: 0, TotInvVal: 223.06 });
  assert.deepEqual(out[1].ValDtls, { AssVal: 100, CgstVal: 0, SgstVal: 0, IgstVal: 18, TotInvVal: 118 });
  assert.deepEqual(out[0].ItemList.map((l: any) => [l.HsnCd, l.Unit, l.GstRt]), [["8413", "NOS", 18], ["2710", "KGS", 5]]);
  assert.deepEqual([out[0].SellerDtls.Gstin, out[0].SellerDtls.Pin, out[0].SellerDtls.Stcd], ["24AABCA1111D1Z5", 360001, "24"]);
  assert.deepEqual([out[1].BuyerDtls.Pin, out[1].BuyerDtls.Pos], [400001, "27"]);
});

test("TAX-02 a missing legal field stops the e-invoice file and is named", () => {
  assert.throws(() => exportEinvoiceJson(company({}, { company_tax_id: "" })), /the company's GSTIN/);
  assert.throws(() => exportEinvoiceJson(company({}, { company_address: "4 Mill Road, Rajkot" })), /PIN code in the company's address/);
  assert.throws(() => exportEinvoiceJson(company({ products: [{ id: "P", name: "Pump", base_uom: "EA" }, { id: "Q", name: "Oil", hsn_code: "2710" }] })), /HSN code of Pump/);
  assert.throws(() => exportEinvoiceJson(company({ invoices: company().invoices!.slice(2) })), /only for registered customers/);
});

test("TAX-03 the GSTR-1 rows add up to the same tax as the invoice", () => {
  const row = exportGstr1Csv(company()).text.split("\n").find((l) => l.includes("INV-1"))!;
  assert.match(row, /,200\.05,11\.51,11\.50,0\.00,223\.06,/);
});

test("TAX-04 with no rate on an invoice, no file makes one up", () => {
  const invoices = [{ id: "INV-9", kind: "invoice", customer: "FAR", date: "2027-01-05", due_date: "2027-02-04", payments: [], lines: [{ product: "P", qty: 1, price: 100 }] }];
  const [one] = JSON.parse(exportEinvoiceJson(company({ invoices })).text);
  assert.equal(one.ValDtls.TotInvVal, 100);
  assert.equal(one.ItemList[0].GstRt, 0);
});
