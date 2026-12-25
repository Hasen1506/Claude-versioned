import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };

test("the hours asked for show before the plan, and which week's work makes them", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "capacity");
  await expect(page.getByTestId("week-load-answer")).toContainText(/By .* it is [\d.,]+ h short/);
  const full = page.getByTestId("week-load").getByRole("button").filter({ hasText: /^1\d\d(\.\d)?\s?%/ }).first();
  await full.click();
  await expect(page.getByTestId("week-load-detail")).toContainText(/asked for .* h, has .* h/);
  await expect(page.getByTestId("week-load-detail").getByRole("listitem").first()).toContainText(/units, .* h/);
});

test("a late order has one date in Orders and Promise dates, and Improve changes nothing in the plan", async ({ page }) => {
  await openExample(page, "kitchenware_network", "selling/orders/SO-88221");
  const row = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "By the plan" }) }).getByRole("row").filter({ hasText: "SO-88221" });
  const [wanted, , planned] = await Promise.all([6, 7, 8].map(async (i) => (await row.getByRole("cell").nth(i).innerText()).trim()));
  expect(planned).toMatch(/\d+ \w{3}/);
  expect(planned).not.toBe(wanted);
  const day = /\d+ \w{3}/.exec(planned)![0];
  await open(page, "promise");
  await expect(page.getByRole("main").getByRole("row").filter({ hasText: "SO-88221" }).filter({ hasText: day }).first()).toBeVisible();

  const plan = () => page.evaluate(() => localStorage.getItem("scp.dataset.v1"));
  const before = await plan();
  await open(page, "schedule");
  const run = page.getByRole("button", { name: /^(Run|Schedule)/ }).first(), improve = page.getByTestId("optimize-sa-btn");
  await expect(async () => {   // the schedule may come by itself in the moment the page opens
    if (!(await improve.isVisible())) await run.click({ timeout: 1_000 });
    await expect(improve).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 40_000 });
  await settled(page);
  await improve.click();
  await settled(page);
  await expect(page.getByRole("button", { name: "Back to the plan's own" })).toBeVisible();
  expect(await plan()).toBe(before);
  await page.getByRole("button", { name: "Back to the plan's own" }).click();
  await settled(page);
  await expect(page.getByRole("button", { name: "Back to the plan's own" })).toHaveCount(0);
});
