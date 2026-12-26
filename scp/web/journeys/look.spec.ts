// Water is a second look over the same pages. The current look, with its colour themes, stays as it is.
import { expect, openExample, test } from "./base";
import type { Page } from "@playwright/test";

const theme = (page: Page) => page.locator("html").getAttribute("data-theme");
const words = (page: Page) => page.locator("main").innerText();

test("Water is a switch: the page and its figures stay, and going back finds the colour theme that was on", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "plan");
  await page.getByTestId("appearance-btn").click();
  await page.getByTestId("theme-opt-sepia").click();
  const before = await words(page), look = page.getByRole("group", { name: "Look" });
  await look.getByRole("button", { name: "Water" }).click();
  expect(await theme(page)).toBe("water");
  expect((await words(page)).toLowerCase()).toBe(before.toLowerCase());
  await expect(page.getByTestId("theme-switch")).toHaveCount(0);   // its colours are Water's own
  await expect.poll(() => page.evaluate(() => [...document.fonts].some((f) => f.family.includes("Onest") && f.status === "loaded"))).toBe(true);

  await page.reload();
  await expect(page.locator("main h1").first()).toBeVisible();
  expect(await theme(page)).toBe("water");
  await page.getByTestId("appearance-btn").click();
  await look.getByRole("button", { name: "Current" }).click();
  expect(await theme(page)).toBe("sepia");
  await expect(page.getByTestId("theme-opt-sepia")).toHaveAttribute("aria-pressed", "true");
});

test("the current look asks for nothing of Water's", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (r) => { if (/onest|waterFont/i.test(r.url())) asked.push(r.url()); });
  await openExample(page, "chennai_port_pumps");
  expect(asked).toEqual([]);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("the look is changed from the More menu, and no page gets wider than the screen", async ({ page }) => {
    await openExample(page, "chennai_port_pumps");
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Use the Water look" }).click();
    expect(await theme(page)).toBe("water");
    for (const hash of ["home", "plan", "plan/week", "buying", "schedule", "tower", "selling/new", "setup/products", "account"]) {
      await page.evaluate((h) => { location.hash = `#/${h}`; }, hash);
      await expect(page.locator("main h1").first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), hash).toBeLessThanOrEqual(0);
    }
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Use the current look" }).click();
    expect(await theme(page)).toBe("mono");
  });
});
