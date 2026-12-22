import { expect, openExample, settled, test } from "./base";
import { PAGES } from "../src/lib/nav";

test("a number tile draws nothing that has no data behind it", async ({ page }) => {
  await openExample(page, "kitchenware_network", "quality");
  for (const id of ["quality", "msme", "variants", "verticals"]) {
    await page.evaluate((r) => { location.hash = `#/${r}`; }, id);
    await expect(page.locator("main .tile").first(), id).toBeVisible();
    await settled(page);
    await expect(page.locator("main .tile [aria-hidden]"), id).toHaveCount(0);
  }
});

test("the shell is a rail and one tab row, and each page is headed with its name in the navigation", async ({ page }) => {
  await openExample(page, "kitchenware_network", "plan");
  await expect(page.locator(".flow-ribbon, .crumb-trail .crumb-now, .rail select")).toHaveCount(0);
  await expect(page.locator(".section-tabs")).toHaveCount(1);
  await expect(page.locator(".rail .rail-mode-bar")).toHaveCount(0);
  for (const p of PAGES.filter((p) => !["home", "data"].includes(p.id))) {
    await page.evaluate((r) => { location.hash = `#/${r}`; }, p.id);
    await expect(page.locator("main h1").first(), p.id).toHaveText(p.label);
  }
  // a kitchenware maker is not a process plant
  await expect(page.locator(".rail")).not.toContainText("Recall");
  await page.getByTestId("appearance-btn").click();
  await page.getByTestId("mode-btn-guided").click();
  await expect(page.locator(".rail-item", { hasText: "Stock" })).toHaveCount(1);
});
