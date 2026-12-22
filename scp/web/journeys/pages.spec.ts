import { expect, test } from "@playwright/test";
import { PAGES } from "../src/lib/nav";

// Every page opens on a planned example company, on a desktop and a phone, with no error and nothing cut off sideways.
const slices = 4;
for (let s = 0; s < slices; s++) {
  test(`every page opens cleanly (${s + 1} of ${slices})`, async ({ page }) => {
    const problems: string[] = [];
    let at = "start";
    page.on("pageerror", (e) => problems.push(`${at}: ${e.message}`));
    page.on("response", (r) => { if (r.url().includes("/api/") && r.status() >= 400) problems.push(`${at}: ${r.status()} ${new URL(r.url()).pathname}`); });
    await page.goto("/?autostart=1");
    await expect(page.locator("main h1").first()).toBeVisible();
    for (const p of PAGES.filter((_, i) => i % slices === s)) {
      at = p.id;
      await page.evaluate((id) => { location.hash = `#/${id}`; }, p.id);
      await expect(page.locator("main h1").first(), `${p.id} has a title`).toBeVisible();
      await page.waitForLoadState("networkidle");
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (over > 1) problems.push(`${p.id}: ${over}px wider than the screen`);
    }
    expect(problems).toEqual([]);
  });
}
