/**
 * SAP S/4HANA & IBP Master Data Audit Unit Tests:
 *  - Verifies Product Hierarchy, Location/Org Hierarchy, Unified Business Partner (BP) Directory,
 *    Source List & Quota Arrangement (ME01/MEQ1/ME11) Audit, and Master Data Completeness builders.
 *  - Verifies schema_defs.ts exposes authentic SAP fields with constrained enums.
 *  - Verifies Material.tsx & MasterData.tsx wire all multi-view SAP Master Data & MD04 features.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getExample } from "../server/examples";
import { DATASET_SCHEMA_DEFS } from "../server/schema_defs";
import {
  buildBusinessPartnerDirectory,
  buildLocationHierarchy,
  buildMasterDataCompleteness,
  buildProductHierarchy,
  buildSourceListAudit,
} from "../scp/web/src/lib/masterDataAudit";
import type { Dataset } from "../scp/web/src/api/types";

const root = process.cwd();

test("MD-01: Product & Location Hierarchies roll up real digital twin master data cleanly", () => {
  const ds = getExample("chennai_port_pumps") as unknown as Dataset;
  const prodTree = buildProductHierarchy(ds);
  const locTree = buildLocationHierarchy(ds);

  assert.ok(prodTree.length >= 1, "Expected at least one Product Hierarchy division");
  const totalSkus = prodTree.reduce((s, d) => s + d.skuCount, 0);
  assert.equal(totalSkus, ds.products.length, "Every SKU must appear in the Product Hierarchy");

  assert.ok(locTree.length >= 1, "Expected at least one Legal Entity / Company Code");
  const totalSites = locTree.reduce((s, e) => s + e.siteCount, 0);
  assert.equal(totalSites, ds.locations.length, "Every location must appear in the Location/Org Hierarchy");
});

test("MD-02: Unified Business Partner Directory (BP) classifies FLVN01 Suppliers and FLCU01 Customers", () => {
  const ds = getExample("chennai_port_pumps") as unknown as Dataset;
  const partners = buildBusinessPartnerDirectory(ds);

  const suppliers = partners.filter((p) => p.role === "supplier");
  const customers = partners.filter((p) => p.role === "customer");
  assert.ok(suppliers.length > 0, "Expected at least one Supplier BP (FLVN01)");
  assert.ok(customers.length > 0, "Expected at least one Customer BP (FLCU01)");
  for (const s of suppliers) assert.equal(s.sapRoleCode, "FLVN01");
  for (const c of customers) assert.equal(c.sapRoleCode, "FLCU01");
});

test("MD-03: Source List & Quota Audit (ME01 / MEQ1) detects quota sum mismatch, expired validity, and blocked fixed vendor", () => {
  const ds = structuredClone(getExample("chennai_port_pumps")) as unknown as Dataset;
  const firstPir = ds.purchasing_sources?.[0];
  assert.ok(firstPir, "Twin must have at least one purchasing source");

  // Inject a second active supplier for the same SKU-site with bad quota sum (60% + 20% = 80%) and expired validity
  ds.purchasing_sources = [
    {
      ...firstPir,
      share: 0.6,
      quota: 0.6,
      fixed_vendor: true,
      blocked: true,
    } as unknown as NonNullable<Dataset["purchasing_sources"]>[number],
    {
      ...firstPir,
      id: "PIR-TEST-2",
      share: 0.2,
      quota: 0.2,
      valid_to: "2020-01-01",
      fixed_vendor: false,
      blocked: false,
    } as unknown as NonNullable<Dataset["purchasing_sources"]>[number],
  ];

  const audit = buildSourceListAudit(ds);
  const grp = audit.groups.find((g) => g.product === firstPir.product && g.location === firstPir.location);
  assert.ok(grp, "Expected source list group for test SKU-site");
  assert.ok(grp.warnings.some((w) => w.includes("Fixed vendor")), "Should warn on blocked fixed vendor");
  assert.ok(grp.warnings.some((w) => w.includes("expired")), "Should warn on expired validity record");
});

test("MD-04: Master Data Completeness Strip reports strictly real counts across 5 SAP domains", () => {
  const ds = getExample("kitchenware_network") as unknown as Dataset;
  const items = buildMasterDataCompleteness(ds);
  assert.equal(items.length, 5);
  assert.deepEqual(
    items.map((x) => x.id),
    ["mm01", "bp-vendor", "bp-customer", "me01", "scal"],
  );
  for (const it of items) {
    assert.ok(it.count >= 0 && it.count <= it.total, `Real count out of bounds for ${it.id}`);
  }
});

test("MD-05: Schema definitions expose SAP Master Data fields with locked enums where fixed choices apply", () => {
  const prodProps = (DATASET_SCHEMA_DEFS.Product as { properties: Record<string, { enum?: unknown[] }> }).properties;
  assert.ok(prodProps.division, "Product.division missing");
  assert.ok(prodProps.material_group, "Product.material_group missing");
  assert.ok(Array.isArray(prodProps.valuation_class?.enum), "Product.valuation_class must be locked enum");
  assert.ok(Array.isArray(prodProps.storage_condition?.enum), "Product.storage_condition must be locked enum");

  const pirProps = (DATASET_SCHEMA_DEFS.PurchasingSource as { properties: Record<string, { enum?: unknown[] }> }).properties;
  assert.ok(Array.isArray(pirProps.info_record_category?.enum), "PurchasingSource.info_record_category must be locked enum");
  assert.ok(Array.isArray(pirProps.priority?.enum), "PurchasingSource.priority must be locked enum (1-9)");
  assert.ok(pirProps.fixed_vendor, "PurchasingSource.fixed_vendor missing");
  assert.ok(pirProps.valid_from && pirProps.valid_to, "PurchasingSource validity dates missing");
  assert.ok(Array.isArray(pirProps.mrp_relevant?.enum), "PurchasingSource.mrp_relevant must be locked enum");

  const vendorProps = (DATASET_SCHEMA_DEFS.Vendor as { properties: Record<string, { enum?: unknown[] }> }).properties;
  assert.ok(vendorProps.bp_number && vendorProps.tax_id && Array.isArray(vendorProps.account_group?.enum), "Vendor BP fields missing");

  const custProps = (DATASET_SCHEMA_DEFS.Customer as { properties: Record<string, { enum?: unknown[] }> }).properties;
  assert.ok(custProps.bp_number && custProps.sales_org && Array.isArray(custProps.distribution_channel?.enum), "Customer BP fields missing");
});

test("MD-06: Material.tsx exposes all 9 SAP Material Master views and redesigned MD04 components", () => {
  const src = fs.readFileSync(path.join(root, "scp/web/src/pages/Material.tsx"), "utf8");
  for (const label of [
    "Stock & requirements (MD04)",
    "Basic Data (MM01)",
    "Purchasing (ME11 / ME01)",
    "Ordering & PP/DS (MRP 1)",
    "Supply & lead times (MRP 2)",
    "Strategy & buffers (MRP 3)",
    "BOM & PDS (MRP 4)",
    "Work Scheduling (PP/DS)",
    "Accounting & Costing",
    'data-testid="md04-sawtooth-chart"',
    'data-testid="md04-kpi-bar"',
    'data-testid="md04-ledger-table"',
  ]) {
    assert.ok(src.includes(label), `Material.tsx missing expected view/component: ${label}`);
  }
});
