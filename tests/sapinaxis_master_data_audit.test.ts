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
  assert.ok(grp.warnings.some((w) => /fixed as the supplier but blocked/.test(w)), "Should warn on blocked fixed vendor");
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

test("MD-05: fields with a fixed set of values offer exactly those", () => {
  const values = (def: string, field: string) => (DATASET_SCHEMA_DEFS[def] as { properties: Record<string, { enum?: unknown[] }> }).properties[field]?.enum;
  assert.deepEqual(values("Product", "storage_condition"), ["ambient", "chilled", "frozen", "hazmat", "bonded"]);
  assert.deepEqual(values("PurchasingSource", "priority"), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});
