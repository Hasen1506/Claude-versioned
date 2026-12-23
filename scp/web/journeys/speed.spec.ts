import { expect, openExample, settled, test } from "./base";

test("SP-06: Home keeps still while its answers come in on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 823 });
  await openExample(page, "single_product_plant", "home");
  await settled(page);
  await page.route(/\/api\/(plan|promise|tower|sales|purchasing|actuals)$/, async (r) => { await new Promise((done) => setTimeout(done, 400)); await r.continue(); });
  await page.addInitScript(() => {
    const w = window as unknown as { moved: number };
    w.moved = 0;
    new PerformanceObserver((l) => { for (const e of l.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) w.moved += e.value; }).observe({ type: "layout-shift", buffered: true });
  });
  await page.reload();
  await settled(page);
  await expect(page.locator(".hcard[aria-busy]")).toHaveCount(0);
  // 0.1 is where a page starts to feel as if it jumps (web.dev, cumulative layout shift)
  expect(await page.evaluate(() => (window as unknown as { moved: number }).moved)).toBeLessThan(0.1);
});

test("SP-04: the app's own files travel packed", async ({ page }) => {
  const packed: (string | undefined)[] = [];
  page.on("response", (r) => { if (/\/assets\/.*\.(js|css)$/.test(r.url())) packed.push(r.headers()["content-encoding"]); });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  expect(packed.length).toBeGreaterThan(2);
  expect(packed.every((e) => e === "gzip" || e === "br")).toBe(true);
});
