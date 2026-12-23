import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };
const company = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"));

test("PL-34: a product's page shows the safety stock the plan keeps, and why", async ({ page }) => {
  const answer = page.waitForResponse((r) => /\/api\/plan(\?|$)/.test(r.url()) && r.ok());
  await openExample(page, "kitchenware_network", "plan");
  const plan = await (await answer).json();
  const node = plan.nodes.find((n: { location: string; product: string }) => n.location === "PLT-PUNE" && n.product === "RM-SWITCH");
  const kept = Math.round(node.buckets[0].safety_stock).toLocaleString("en-US");
  await open(page, "material/RM-SWITCH/PLT-PUNE/mrp3");
  await expect(page.getByTestId("planned-safety-stock")).toContainText(kept);
  await expect(page.getByTestId("material-impact-bar")).toContainText(`Safety stock ${kept}`);
  await expect(page.getByTestId("safety-stock-why")).toContainText("98% of order cycles without running out");
  // a change is never shown as if it were planned already
  await page.getByLabel("Service level (%)").fill("90");
  await page.getByLabel("Service level (%)").blur();
  await expect(page.getByTestId("planned-safety-stock")).toContainText("before your last change");
  await expect(page.getByTestId("safety-stock-why")).toHaveCount(0);
  await page.getByTestId("material-recalc-plan-btn").click();
  await expect(page.getByTestId("safety-stock-why")).toContainText("90% of order cycles");
});

test("PL-34: a fixed safety stock starts from what the plan keeps today", async ({ page }) => {
  await openExample(page, "kitchenware_network", "plan");
  await open(page, "material/RM-SWITCH/PLT-PUNE/mrp3");
  const kept = Number((await page.getByTestId("planned-safety-stock").locator("b").innerText()).replace(/,/g, ""));
  expect(kept).toBeGreaterThan(0);
  await page.getByTestId("safety-method-fixed").click();
  await expect(page.getByLabel("Units to keep")).toHaveValue(String(kept));
});

test("UX-01: the plan names products, places and machines, not their codes", async ({ page }) => {
  await openExample(page, "kitchenware_network", "plan");
  await open(page, "plan/node/PLT-PUNE/RM-SWITCH");
  const main = page.locator("main");
  await expect(main.locator("[data-detail]")).toContainText("Rotary switch + PCB");
  await open(page, "plan/orders");
  await main.locator("tbody button, tbody a").first().click();
  await expect(main.locator("[data-detail]")).toContainText("What it is for");
  await expect(main.locator("[data-detail]")).not.toContainText(/PLT-PUNE|RM-[A-Z]+|DC-[A-Z]+/);
});

test("a ready-made what-if question plans both cases and shows them side by side", async ({ page }) => {
  await openExample(page, "single_product_plant", "whatif");
  await page.getByTestId("preset-run-demand-surge").click();
  await expect(page.getByTestId("whatif-results")).toBeVisible();
  await expect(page.getByTestId("whatif-visual-bars")).toBeVisible();
});

test("QU-01: goods held for a check return to stock, and nobody is named who was not entered", async ({ page }) => {
  await openExample(page, "kitchenware_network", "quality");
  await page.getByTestId("qm-new-lot-btn").click();
  await page.getByTestId("qm-new-prod").selectOption({ index: 1 });
  await page.getByTestId("qm-new-qty").fill("5");
  await page.getByTestId("qm-create-submit").click();
  await expect.poll(async () => (await company(page)).quality_lots?.length ?? 0).toBeGreaterThan(0);
  await page.getByTestId("qm-pass-qty").fill("5");
  await page.getByTestId("qm-record-decision-btn").click();
  await expect(page.getByTestId("qm-status")).toBeVisible();
  const lot = (await company(page)).quality_lots.at(-1);
  expect(lot.remaining_qty ?? 0).toBe(0);
  expect(JSON.stringify(lot)).not.toContain("QA Team");
});

test("UI-20: the extra-capacity chart draws what it costs, below zero", async ({ page }) => {
  await openExample(page, "kitchenware_network", "finance/capacity");
  if (await page.locator('path[data-column="below"]').count() === 0) {
    await page.getByTestId("capex-add-option-btn").click();
    await page.getByTestId("capex-appraise-btn").click();
  }
  await expect(page.locator('path[data-column="below"]').first()).toBeVisible();
});

test("FO-01: a form shows the value the engine uses when nothing is entered", async ({ page }) => {
  await page.goto("/");
  const ds = await (await page.request.get("/api/examples/single_product_plant")).json();
  delete ds.settings.horizon_days;
  await page.evaluate((d) => localStorage.setItem("scp.dataset.v1", d), JSON.stringify(ds));
  await page.goto("/#/data/settings");
  await page.reload();
  await settled(page);
  await expect(page.getByRole("textbox", { name: /horizon/i }).first()).toHaveValue("182");
});

test("UI-21: on a phone the page's own tab is in view and cards stay inside the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openExample(page, "kitchenware_network", "plan/orders");
  for (const hash of ["plan/orders", "inventory/ddmrp", "finance/capacity", "promise/bop", "quality"]) {
    await open(page, hash);
    for (const tab of await page.locator('main [role="tab"][aria-selected="true"]').all()) await expect(tab).toBeInViewport({ ratio: 0.9 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth), hash).toBeLessThanOrEqual(390);
  }
  for (const hash of ["schedule/orders", "schedule/resources", "material/RM-SWITCH/PLT-PUNE/stock", "material/RM-SWITCH/PLT-PUNE/purchasing"]) {
    await open(page, hash);
    const table = page.locator("main table").first();
    await expect(table).toBeVisible();
    expect(await table.evaluate((t) => { const box = t.closest(".table-wrap") ?? t.parentElement!; return box.scrollWidth - box.clientWidth; }), `${hash} is not cut off`).toBeLessThanOrEqual(1);
    const out = await page.locator("main .cards td:visible, main .cards .input:visible").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().right > 391).length);
    expect(out, hash).toBe(0);
  }
});

test.describe("read in India", () => {
  test.use({ timezoneId: "Asia/Kolkata" });
  test("the shop floor starts at six, not at half past eleven", async ({ page }) => {
    // The factory's first shift starts at 06:00, and MO-0007-01 is released with it, wherever the page is read.
    await openExample(page, "chennai_port_pumps", "schedule/orders");
    await expect(page.locator("tr", { hasText: "MO-0007-01" }).first()).toContainText(/ 06:00/);
    await expect(page.locator("main table").first()).not.toContainText(/ 11:30/);
  });
});
