// Water is a second look over the same pages. The current look, with its colour themes, stays as it is.
import { expect, openExample, test } from "./base";
import type { Page } from "@playwright/test";

const theme = (page: Page) => page.locator("html").getAttribute("data-theme");
const words = (page: Page) => page.locator("main").innerText();

test("Water is a switch: the page and its figures stay, and going back finds the colour theme that was on", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "plan");
  await page.getByTestId("appearance-btn").click();
  await page.getByTestId("theme-opt-sepia").click();
  await expect(page.locator("main").getByText("Calculated", { exact: true }).first()).toBeVisible();   // or the words change by themselves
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

test("Water's river says each customer's share and each week's, the keyboard walks it, and the current look has none", async ({ page }) => {
  await openExample(page, "chennai_port_pumps");
  await expect(page.getByText("What to do this week")).toBeVisible();
  await expect(page.getByTestId("river")).toHaveCount(0);
  await page.getByTestId("appearance-btn").click();
  await page.getByRole("group", { name: "Look" }).getByRole("button", { name: "Water" }).click();
  const river = page.getByTestId("river"), said = river.getByRole("status"), units = async (l: string) => Number((/([\d,]+) late/.exec(l)?.[1] ?? "0").replace(/,/g, ""));
  await expect(said).toContainText("units wanted");
  // the parts add up to the total, and the total is the one on the card below
  const late = await units((await said.innerText()).replace(" of them", ""));
  const parts = await Promise.all((await river.getByRole("listitem").allInnerTexts()).map(units));
  expect(late).toBeGreaterThan(0);
  expect(parts.reduce((a, b) => a + b, 0)).toBe(late);
  await expect(page.locator(".hcard em", { hasText: `${late.toLocaleString("en-US")} units` })).toBeVisible();
  await river.getByRole("slider").focus();
  await page.keyboard.press("ArrowRight");
  const first = await said.innerText();
  await page.keyboard.press("ArrowRight");
  await expect(said).not.toHaveText(first);
  await page.keyboard.press("Escape");
  await expect(said).toContainText("units wanted");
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
    // the account page first: signed out it can be a page of its own, without the app's menu
    for (const hash of ["account", "home", "plan", "plan/week", "buying", "schedule", "tower", "selling/new", "setup/products"]) {
      await page.evaluate((h) => { location.hash = `#/${h}`; }, hash);
      await expect(page.locator("main h1").first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), hash).toBeLessThanOrEqual(0);
    }
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Use the current look" }).click();
    expect(await theme(page)).toBe("mono");
  });
});
