import { expect, openExample, settled, test } from "./base";

test("a number tile draws nothing that has no data behind it", async ({ page }) => {
  await openExample(page, "kitchenware_network", "quality");
  for (const id of ["quality", "msme", "variants", "verticals"]) {
    await page.evaluate((r) => { location.hash = `#/${r}`; }, id);
    await expect(page.locator("main .tile").first(), id).toBeVisible();
    await settled(page);
    await expect(page.locator("main .tile [aria-hidden]"), id).toHaveCount(0);
  }
});
