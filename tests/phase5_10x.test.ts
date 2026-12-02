import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples.ts";
import { runPlan } from "../server/engine/core.ts";
import { runFinance, runTower } from "../server/engine/analytics.ts";
import { NAV } from "../scp/web/src/lib/nav.ts";
import {
  buildCommandItems,
  buildExecutiveDigest,
  filterNavForMode,
  searchCommandItems,
} from "../scp/web/src/lib/workspaceMode.ts";

test("Phase 5.2: Role-Adaptive Workspace Mode streamlines navigation for Executive & Guided personas", () => {
  const expertNav = filterNavForMode(NAV, "expert");
  const execNav = filterNavForMode(NAV, "executive");
  const guidedNav = filterNavForMode(NAV, "guided");

  assert.equal(expertNav, NAV, "Expert mode preserves full navigation");
  const execItems = execNav.flatMap((g) => g.items);
  assert.ok(execItems.length <= 8, "Executive rail stays streamlined for non-technical leaders");
  assert.equal(execItems[0].label, "Executive Brief");

  const guidedItems = guidedNav.flatMap((g) => g.items);
  assert.ok(guidedItems.length >= 6 && guidedItems.length <= expertNav.flatMap((g) => g.items).length);
});

test("Phase 5.2: Executive Digest translates live MRP + Finance + Control Tower into plain-English KPIs & actions", () => {
  const ds = getExample("kitchenware_network")!;
  const plan = runPlan(ds);
  const finance = runFinance(ds);
  const tower = runTower(ds);

  const digest = buildExecutiveDigest(ds as never, plan as never, finance as never, tower as never);
  assert.ok(digest.otif !== null && digest.otif >= 0 && digest.otif <= 1, "OTIF ratio populated");
  assert.ok(digest.revenue !== null && digest.revenue > 0, "Revenue populated");
  assert.ok(digest.inventoryValue !== null && digest.inventoryValue >= 0, "Inventory cash populated");
  assert.ok(digest.actions.length >= 1, "At least one plain-English action card generated");
});

test("Phase 5.3: Command Palette fuzzy search ranks workbenches, master tables, products, and locations", () => {
  const ds = getExample("kitchenware_network")!;
  const items = buildCommandItems(ds as never, "expert");
  assert.ok(items.length > 40, "Command palette indexes workbenches, master tables, SKUs, and locations");

  const execHits = searchCommandItems(items, "executive");
  assert.ok(execHits.some((x) => x.id === "nav-exec" || x.id === "act-exec"), "Finds Executive Brief");

  const skuHits = searchCommandItems(items, "mixer");
  assert.ok(skuHits.some((x) => x.group === "Products"), "Finds live products by name");

  const mdHits = searchCommandItems(items, "planning policies");
  assert.ok(mdHits.some((x) => x.route === "data/location_products"), "Finds Master Data tables");
});
