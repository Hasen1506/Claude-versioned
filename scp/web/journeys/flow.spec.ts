// What a walk through the app as a first-timer, a planner and an owner ran into: work not named, tasks left with no way
// back, and half-filled forms lost.
import { expect, openExample, settled, test } from "./base";
import { PASSWORD } from "./people";
import type { Page } from "@playwright/test";

const jump = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };

test("Home names what to make and buy this week, and its link opens those orders with their dates", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const start = (await (await page.request.get("/api/examples/chennai_port_pumps")).json()).settings.planning_start as string;
  await page.clock.setFixedTime(new Date(`${start}T06:00:00Z`));   // the day this example's plan starts
  await openExample(page, "chennai_port_pumps");
  const main = page.locator("main");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("7 orders to start today, 17 this week");
  await expect(main.getByRole("region", { name: "Make this week" })).toContainText("60 Export end-suction pump 10 HPtoday");
  await expect(main.getByRole("region", { name: "Buy this week" }).getByRole("listitem").first()).toContainText("today");
  await main.getByRole("link", { name: "Review this week's orders" }).click();
  await settled(page);
  await expect(main.getByText("17 orders", { exact: true })).toBeVisible();
  const table = main.locator("table.t").first();
  await expect(table.locator("tbody tr")).toHaveCount(17);
  for (const head of ["Start", "Available"]) await expect(table.getByRole("columnheader", { name: head })).toBeInViewport({ ratio: 1 });
  await main.getByLabel("starts this week").click();
  await settled(page);
  expect(await table.locator("tbody tr").count()).toBeGreaterThan(200);
});

test("the late units listed on Home add up to the total above them", async ({ page }) => {
  await openExample(page, "chennai_port_pumps");
  const card = page.locator("main").getByRole("region", { name: "Will customers get what they need?" });
  await expect(card.locator("li")).toHaveCount(3);
  const total = Number((await card.locator("em").first().textContent())!.replace(/\D/g, ""));
  const parts = (await card.locator("li b").allTextContents()).map(Number);
  expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
});

test("a link inside a page offers the way back to it; the menu does not", async ({ page }) => {
  await openExample(page, "chennai_port_pumps");
  const back = page.getByTestId("back-to-page");
  await page.locator("main").getByRole("link", { name: "Check a new order" }).click();
  await expect(back).toHaveText("← Back to Home");
  await back.click();
  await expect(page).toHaveURL(/#\/home$/);
  await expect(back).toHaveCount(0);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /^Buying/ }).click();
  await settled(page);
  await expect(back).toHaveCount(0);
});

test("a half-filled form is as it was left after another page and the browser's Back", async ({ page }) => {
  await openExample(page, "chennai_port_pumps");
  const main = page.locator("main");
  for (const [form, field, value] of [
    ["selling/new", "Their order number", "PO-77"], ["selling/new", "Line 10 quantity", "77"],
    ["promise/simulate", "Quantity", "77"], ["setup/products", "Selling price", "77"],
    ["buying", "Find requisitions", "motor"],
  ]) {
    await jump(page, form);
    await main.getByLabel(field, { exact: true }).fill(value);
    await jump(page, "network");
    await page.goBack();
    await expect(main.getByLabel(field, { exact: true }), `${field} on ${form}`).toHaveValue(value);
  }
  // a form that was sent starts afresh the next time
  await jump(page, "selling/new");
  await main.getByRole("button", { name: "Take the order" }).click();
  await expect(main.getByRole("status").first()).toBeVisible();
  await expect(main.getByLabel("Their order number")).toHaveValue("");
  await jump(page, "network");
  await jump(page, "selling/new");
  await expect(main.getByLabel("Line 10 quantity")).toHaveValue("1");
});

test("signing in from the middle of the work goes back to it, and never keeps the password typed", async ({ page }) => {
  const email = `flow-${Date.now()}@example.test`;
  await page.request.post("/api/auth/signup", { data: { email, name: "Asha", password: PASSWORD } });
  await page.context().clearCookies();
  await openExample(page, "chennai_port_pumps", "buying");
  const menu = page.getByRole("navigation", { name: "Main" }), main = page.locator("main");
  await menu.getByRole("link", { name: "Sign in" }).click();
  await main.getByLabel("E-mail").first().fill(email);
  await main.getByLabel(/^Password/).first().fill("half-typed");
  await jump(page, "privacy");
  await page.goBack();
  await expect(main.getByLabel("E-mail").first()).toHaveValue(email);
  await expect(main.getByLabel(/^Password/).first()).toHaveValue("");
  await jump(page, "buying");
  await menu.getByRole("link", { name: "Sign in" }).click();
  await main.getByLabel(/^Password/).first().fill(PASSWORD);
  await main.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/#\/buying$/);

  // on a shared computer, the next person does not find what this one had half typed
  const order = main.getByLabel("Their order number");
  await jump(page, "selling/new");
  await order.fill("PO-77");
  await jump(page, "account");
  await main.getByRole("button", { name: "Sign out", exact: true }).first().click();
  await expect(main.getByRole("heading", { name: "Sign in" }).first()).toBeVisible();
  await openExample(page, "chennai_port_pumps", "selling/new");
  await expect(order).toHaveValue("");
});

test("measures with nothing to measure yet are one closed list, not cards", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "tower");
  const main = page.locator("main");
  await expect(main.locator(".kpi-card").filter({ hasText: "No data" })).toHaveCount(0);
  const list = main.locator("details.kpi-waiting");
  await list.locator("summary").click();
  const said = Number((await list.locator("summary").textContent())!.match(/\d+/)![0]);
  await expect(list.getByRole("listitem")).toHaveCount(said);
});

test("the planning board is on the first screen, and each place in the menu has its own icon", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openExample(page, "chennai_port_pumps", "schedule");
  await expect(page.getByTestId("ppds-gantt").locator("[role=button], [data-op]").first()).toBeInViewport();
  const icons = await page.locator("#main-nav .rail-icon").evaluateAll((els) => els.map((e) => e.innerHTML));
  expect(new Set(icons).size).toBe(icons.length);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("the board's own controls are whole, and the board starts on the first screen", async ({ page }) => {
    await openExample(page, "chennai_port_pumps", "schedule");
    const pick = page.getByTestId("gantt-rule-switcher"), card = page.locator(".panel", { has: pick });
    const a = (await pick.boundingBox())!, b = (await card.boundingBox())!;
    expect(a.x + a.width).toBeLessThanOrEqual(b.x + b.width);
    expect(a.width).toBeGreaterThan(150);
    await expect(page.getByTestId("ppds-gantt")).toBeInViewport();
  });
});
