/**
 * Phase 9 10x Enterprise Usability & Missing Verticals Verification Tests:
 *   9.1 Smart Auto-Bootstrapping Imports (messy CSVs, unknown SKUs & stores, wide-format unpivot)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { getExample, getJsonSchema } from "../server/examples.ts";
import { runPlan, validateDataset } from "../server/engine/core.ts";
import { runForecast } from "../server/engine/forecast.ts";
import { parseDelimited } from "../scp/web/src/lib/tabular.ts";
import { columnsFor, unpivotPeriods } from "../scp/web/src/lib/importer.ts";
import {
  commitImportWithBootstrap,
  previewImportWithBootstrap,
} from "../scp/web/src/lib/importBootstrap.ts";
import type { JsonSchema } from "../scp/web/src/api/client.ts";
import type { Dataset } from "../scp/web/src/api/types.ts";

test("9.1 Messy Demand & History CSV with unknown SKUs and stores auto-bootstraps Master Data cleanly", () => {
  const ds = structuredClone(getExample("kitchenware_network")!) as unknown as Dataset;
  const schema = getJsonSchema() as unknown as JsonSchema;
  const histCols = columnsFor(schema, "history", "records");

  // Messy real-world sales export: alternate headers ("SKU", "Store", "Sales Qty", "Month")
  // referencing brand-new SKUs and stores not yet registered in Master Data.
  const messyCsv = [
    "SKU,Store,Month,Sales Qty",
    "CERAMIC-WOK-32,Austin Flagship Store,2026-01,180",
    "CERAMIC-WOK-32,Austin Flagship Store,2026-02,210",
    "CERAMIC-WOK-32,Austin Flagship Store,2026-03,195",
    "CERAMIC-WOK-32,Austin Flagship Store,2026-04,230",
    "BAMBOO-STEAMER-24,Seattle Retail Outlet,2026-01,95",
    "BAMBOO-STEAMER-24,Seattle Retail Outlet,2026-02,110",
    "BAMBOO-STEAMER-24,Seattle Retail Outlet,2026-03,105",
    "BAMBOO-STEAMER-24,Seattle Retail Outlet,2026-04,125",
  ].join("\n");

  const grid = parseDelimited(messyCsv);
  const opt = {
    dayFirst: false,
    periodSpread: "week" as const,
    replace: false,
    autoBootstrap: true,
  };

  // Preview confirms zero skipped rows and detects 2 new products + 2 new stores
  const preview = previewImportWithBootstrap(ds, grid, histCols, "history", "records", opt);
  assert.equal(preview.plan.products.length, 2, "Expected 2 unknown products detected");
  assert.equal(preview.plan.locations.length, 2, "Expected 2 unknown stores detected");
  assert.equal(preview.plan.locations[0].type, "store", "Expected store type inferred from name");
  assert.equal(preview.plan.locations[1].type, "store", "Expected store type inferred from outlet name");
  assert.equal(
    preview.res.rows.filter((r) => !r.record).length,
    0,
    "Preview with autoBootstrap=true should have 0 rejected rows",
  );

  // Commit atomically into the dataset
  const committed = commitImportWithBootstrap(ds, grid, histCols, "history", "records", opt);
  assert.equal(committed.imported, 8, "All 8 messy history rows should import");
  assert.equal(committed.skipped, 0, "Zero rows should be skipped");
  assert.equal(committed.created.createdProducts, 2);
  assert.equal(committed.created.createdLocations, 2);
  assert.equal(committed.created.createdLocationProducts, 2);

  // Verify the newly created entities exist in Master Data with clean types
  const wok = (ds.products ?? []).find((p) => p.id === "CERAMIC-WOK-32");
  const austin = (ds.locations ?? []).find((l) => l.name === "Austin Flagship Store");
  assert.ok(wok, "Auto-bootstrapped SKU must exist in products");
  assert.ok(austin, "Auto-bootstrapped store must exist in locations");
  assert.equal(austin!.type, "store");
  assert.ok(
    (ds.location_products ?? []).some((lp) => lp.product === wok!.id && lp.location === austin!.id),
    "Auto-bootstrapped location_products pair must exist",
  );

  // Downstream validation, forecasting, and supply planning must all succeed with 0 blocking errors
  const val = validateDataset(ds as never);
  const errors = val.issues.filter((i) => i.severity === "error");
  assert.equal(errors.length, 0, `Expected 0 validation errors after bootstrap, got: ${JSON.stringify(errors)}`);

  const fc = runForecast(ds as never);
  assert.equal(fc.ok, true, "Forecast engine must run cleanly on auto-bootstrapped dataset");

  const plan = runPlan(ds as never);
  assert.equal(plan.ok, true, "Supply plan engine must run cleanly on auto-bootstrapped dataset");
});

test("9.1 Wide-format monthly unpivot respects autoBootstrap opt-out vs ON", () => {
  const dsOff = structuredClone(getExample("kitchenware_network")!) as unknown as Dataset;
  const dsOn = structuredClone(getExample("kitchenware_network")!) as unknown as Dataset;
  const schema = getJsonSchema() as unknown as JsonSchema;
  const demandCols = columnsFor(schema, "demand", "records");

  const wideCsv = [
    "Item Code,Branch,2026-05,2026-06,2026-07",
    "NEW-AIRFRYER-XL,Chicago West Store,420,460,510",
  ].join("\n");

  const rawGrid = parseDelimited(wideCsv);
  const unpivoted = unpivotPeriods(rawGrid, false);
  assert.ok(unpivoted, "Wide monthly spreadsheet should unpivot cleanly");
  assert.equal(unpivoted!.periods, 3, "Should detect 3 monthly period columns");

  // With autoBootstrap OFF: unknown SKU & store rows are safely skipped
  const offRes = commitImportWithBootstrap(dsOff, unpivoted!.grid, demandCols, "demand", "records", {
    dayFirst: false,
    periodSpread: "week",
    replace: false,
    autoBootstrap: false,
  });
  assert.equal(offRes.imported, 0, "With autoBootstrap=false, unknown SKU rows should be skipped");
  assert.equal(offRes.skipped, 3, "All 3 unpivoted rows should report skipped when opt-out is set");

  // With autoBootstrap ON: 100% of unpivoted rows import and auto-create SKU + Store + LocationProduct
  const onRes = commitImportWithBootstrap(dsOn, unpivoted!.grid, demandCols, "demand", "records", {
    dayFirst: false,
    periodSpread: "week",
    replace: false,
    autoBootstrap: true,
  });
  assert.equal(onRes.imported, 3, "With autoBootstrap=true, all 3 unpivoted demand rows should import");
  assert.equal(onRes.skipped, 0);
  assert.equal(onRes.created.createdProducts, 1);
  assert.equal(onRes.created.createdLocations, 1);
  assert.equal(onRes.created.createdLocationProducts, 1);

  const val = validateDataset(dsOn as never);
  assert.deepEqual(val.issues.filter((i) => i.severity === "error"), []);
});
